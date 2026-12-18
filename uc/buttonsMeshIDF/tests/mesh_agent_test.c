/* Rules of mesh_agent.h, and whole networks of agents on simulated radios.
 *
 * The model of the mesh stack is pessimistic where its behaviour is closed:
 * it searches only its own channel, elects a root only among nodes that hear
 * the router, drops the children of a node that restarts, and loses some of
 * the nodes when the mesh changes channel.
 * Usage: mesh-agent-test [seeds] [first seed] [-v]
 */
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include "mesh_agent.h"

// ====================
// Rules
// ====================

static const uint8_t AP_A[6] = {2, 0, 0, 0, 0, 0xA}, AP_B[6] = {2, 0, 0, 0, 0, 0xB};

/* What MESH_DO_WARN sends from one node to another: ages in whole seconds,
 * which arrive @p delay ms later. */
static void pass_on(const mesh_agent_t* from, mesh_agent_t* to, int64_t now, int delay) {
    for (int i = 0; i < MESH_FAILED_MAX; i++) {
        const router_failed_t* f = &from->failed[i];
        if (f->nowhere) mesh_agent_failed(to, now + delay, f->bssid, f->count, now > f->at ? (now - f->at) / 1000 * 1000 : 0);
    }
}

static void test_rules(void) {
    // Surveys merge repeated sightings and keep the strongest.
    mesh_survey_t s = {0};
    survey_add_router(&s, AP_A, 11, -70);
    survey_add_router(&s, AP_A, 11, -60);
    survey_add_router(&s, AP_B, 6, -50);
    survey_add_router(&s, AP_B, 12, -40);  // not usable
    survey_add_router(&s, AP_B, 0, -40);
    assert(s.router_count == 2 && s.routers[0].rssi == -60 && s.routers[1].channel == 6);
    const uint8_t r1[6] = {1}, r2[6] = {2};
    survey_add_mesh(&s, r1, 6, -90, 3, false);
    survey_add_mesh(&s, r1, 6, -70, 2, false);
    survey_add_mesh(&s, r2, 11, -75, 9, false);
    assert(s.mesh_count == 2 && s.meshes[0].rssi == -70 && s.meshes[0].nodes == 3);
    assert(survey_best_mesh(&s, -85, NULL)->channel == 11);
    assert(survey_best_mesh(&s, -85, r2)->channel == 6);
    assert(!survey_best_mesh(&s, -60, NULL));
    for (int i = 0; i < 40; i++) {  // a crowded band never overflows
        const uint8_t other[6] = {9, i};
        survey_add_router(&s, other, 1 + i % 11, -80);
        survey_add_mesh(&s, other, 1 + i % 11, -80, 1, true);
    }
    assert(s.router_count == MESH_SEEN_MAX && s.mesh_count == MESH_SEEN_MAX);

    // Exactly one of two different meshes gives way, on both sides alike.
    mesh_seen_t m[] = {{.root = {1}, .nodes = 3, .online = true}, {.root = {2}, .nodes = 3, .online = true},
                       {.root = {3}, .nodes = 9}, {.root = {4}, .nodes = 5, .online = true}};
    for (int i = 0; i < 4; i++)
        for (int j = 0; j < 4; j++) assert(i == j ? !mesh_outranks(&m[i], &m[j])
                                                  : mesh_outranks(&m[i], &m[j]) != mesh_outranks(&m[j], &m[i]));
    assert(mesh_outranks(&m[0], &m[2]) && mesh_outranks(&m[3], &m[0]) && mesh_outranks(&m[0], &m[1]));

    // A mesh that finds no place in one of similar size gains enough weight to
    // attract that one, but a single node never attracts a whole house.
    mesh_agent_t small = {.nodes = 5}, big = {.nodes = 9};
    assert(mesh_agent_weight(&small) == 5 && mesh_agent_weight(&big) == 9);
    small.merges = 2;
    assert(mesh_agent_weight(&small) > mesh_agent_weight(&big));
    small = (mesh_agent_t){.nodes = 1, .merges = MESH_MERGE_DOUBLINGS};
    assert(mesh_agent_weight(&small) < mesh_agent_weight(&big));

    // Our access point wins wherever it went; others only after a while,
    // unless they are on our channel or we know none.
    mesh_agent_t a = {.home = {.channel = 11}, .known = true};
    memcpy(a.home.bssid, AP_A, 6);
    survey_add_router(&a.survey, AP_B, 6, -40);
    assert(!agent_router(&a, 0, 0, INT8_MIN) && agent_router(&a, 0, MESH_OTHER_AP_MS, INT8_MIN)->channel == 6);
    survey_add_router(&a.survey, AP_A, 1, -84);
    assert(agent_router(&a, 0, 0, INT8_MIN)->channel == 1 && agent_router(&a, 0, MESH_OTHER_AP_MS, INT8_MIN)->channel == 1);
    // Unless it is too weak for a scout, which takes a strong one instead.
    assert(agent_router(&a, 0, MESH_OTHER_AP_MS, MESH_MERGE_RSSI)->channel == 6);
    survey_clear(&a.survey);
    survey_add_router(&a.survey, AP_B, 11, -84);
    assert(agent_router(&a, 0, 0, INT8_MIN)->channel == 11);
    // Without a known one, nodes agree on a channel rather than on a signal.
    memset(a.home.bssid, 0, 6);
    survey_clear(&a.survey);
    a.home.channel = 3;
    survey_add_router(&a.survey, AP_A, 6, -74);
    survey_add_router(&a.survey, AP_B, 9, -30);
    assert(agent_router(&a, 0, 0, INT8_MIN)->channel == 6);
    survey_clear(&a.survey);
    survey_add_router(&a.survey, AP_A, 6, -84);
    survey_add_router(&a.survey, AP_B, 9, -30);
    assert(agent_router(&a, 0, 0, INT8_MIN)->channel == 9);

    // An access point that has let a root down comes after all others, ours or
    // not, the one that failed less often first: for half an hour, twice as
    // long after every further failure in a row, up to 8 hours.
    mesh_agent_t f = {.home = {.channel = 11}, .known = true, .role = ROLE_OFFLINE, .channel = 11};
    memcpy(f.home.bssid, AP_A, 6);
    survey_add_router(&f.survey, AP_A, 11, -50);
    survey_add_router(&f.survey, AP_B, 1, -70);
    agent_fail(&f, AP_A, 1000, true);
    assert(agent_failures(&f, AP_A, 1000) == 1 && !agent_failures(&f, AP_B, 1000));
    assert(!memcmp(agent_router(&f, 1000, 0, INT8_MIN)->bssid, AP_A, 6));  // the other one only after a while
    assert(!memcmp(agent_router(&f, 1000, MESH_OTHER_AP_MS, INT8_MIN)->bssid, AP_B, 6));
    agent_fail(&f, AP_B, 2000, true);
    assert(!memcmp(agent_router(&f, 2000, MESH_OTHER_AP_MS, INT8_MIN)->bssid, AP_A, 6));
    agent_fail(&f, AP_A, 3000, true);
    assert(!memcmp(agent_router(&f, 3000, MESH_OTHER_AP_MS, INT8_MIN)->bssid, AP_B, 6));
    assert(agent_failures(&f, AP_B, 1999 + MESH_DISTRUST_MS) == 1 && !agent_failures(&f, AP_B, 2000 + MESH_DISTRUST_MS));
    int64_t later = 3000 + 2 * MESH_DISTRUST_MS;
    assert(agent_failures(&f, AP_A, later - 1) == 2 && !agent_failures(&f, AP_A, later));
    assert(!memcmp(agent_router(&f, later, MESH_OTHER_AP_MS, INT8_MIN)->bssid, AP_A, 6));
    agent_fail(&f, AP_A, later, true);  // still in a row: it has not worked since
    assert(agent_failures(&f, AP_A, later + 4 * MESH_DISTRUST_MS - 1) == 3);
    for (int i = 0; i < 20; i++) agent_fail(&f, AP_A, later, true);
    assert(agent_failures(&f, AP_A, later + 16 * MESH_DISTRUST_MS - 1) == 9);
    assert(!agent_failures(&f, AP_A, later + 16 * MESH_DISTRUST_MS));
    // Once it has worked, it is as good as new.
    assert(agent_forget(&f, AP_B, 3000) && !agent_forget(&f, AP_B, 3000));
    assert(!agent_failures(&f, AP_B, 3000) && agent_failures(&f, AP_A, later) == 9);
    agent_fail(&f, AP_B, 4000, true);
    assert(agent_failures(&f, AP_B, 4000) == 1);
    // A node keeps the latest failures, in place of the oldest.
    const uint8_t aps[4][6] = {{9, 0}, {9, 1}, {9, 2}, {9, 3}};
    const int64_t times[3] = {3, 5, 1};
    memset(f.failed, 0, sizeof(f.failed));
    for (int i = 0; i < 3; i++) agent_fail(&f, aps[i], times[i], false);
    agent_fail(&f, aps[3], 7, true);
    assert(agent_failures(&f, aps[0], 7) && agent_failures(&f, aps[1], 7) && !agent_failures(&f, aps[2], 7) &&
           agent_failures(&f, aps[3], 7));
    for (int i = 0; i < 2 * MESH_FAILED_MAX; i++) {
        const uint8_t other[6] = {8, i};
        agent_fail(&f, other, 4000 + i, true);
        assert(agent_failures(&f, other, 5000) == 1);
    }
    // Nodes learn from the root how its router does, also that it works again.
    // That does not make them forget about other access points.
    mesh_agent_t told_node = {.role = ROLE_MEMBER};
    mesh_agent_failed(&told_node, 1000, AP_B, 2, 0);
    assert(agent_failures(&told_node, AP_B, 999 + 2 * MESH_DISTRUST_MS) == 2);
    for (int i = 0; i < 3; i++) mesh_agent_failed(&told_node, 2000, aps[i], 1, 0);
    assert(!agent_failures(&told_node, AP_B, 2000));
    mesh_agent_failed(&told_node, 3000, AP_A, 0, 0);
    for (int i = 0; i < 3; i++) assert(agent_failures(&told_node, aps[i], 3000) == 1);
    mesh_agent_failed(&told_node, 3000, aps[1], 0, 0);
    assert(!agent_failures(&told_node, aps[1], 3000) && agent_failures(&told_node, aps[2], 3000));
    mesh_agent_failed(&told_node, 10000, AP_A, 1, 5000);  // as long as at the root
    assert(agent_failures(&told_node, AP_A, 4999 + MESH_DISTRUST_MS) && !agent_failures(&told_node, AP_A, 5000 + MESH_DISTRUST_MS));
    // The worse news wins.
    mesh_agent_failed(&told_node, 20000, AP_A, 2, 0);
    mesh_agent_failed(&told_node, 30000, AP_A, 1, 20000);
    assert(agent_failures(&told_node, AP_A, 19999 + 2 * MESH_DISTRUST_MS) == 2);
    mesh_agent_failed(&told_node, 30000, AP_A, 1, 0);
    assert(agent_failures(&told_node, AP_A, 29999 + 2 * MESH_DISTRUST_MS) == 2);
    // A node that joins another mesh tells its root, which tells all its
    // nodes, except that its own router works.
    assert(mesh_agent_up(&told_node, 40000, 6, AP_B, AP_B).act == MESH_DO_NOTHING && told_node.warn);
    assert(mesh_agent_next(&told_node, 40000).act == MESH_DO_WARN && !told_node.warn);
    mesh_agent_t root = {.id = {1}, .role = ROLE_OFFLINE, .channel = 6, .at = INT64_MAX, .check_at = INT64_MAX};
    pass_on(&told_node, &root, 41000, 0);
    assert(agent_failures(&root, AP_A, 41000) == 2 && root.warn);
    assert(mesh_agent_next(&root, 41000).act == MESH_DO_WARN && !root.warn);
    pass_on(&told_node, &root, 42000, 0);  // nothing new
    assert(!root.warn && mesh_agent_next(&root, 42000).act != MESH_DO_WARN);
    mesh_agent_up(&root, 50000, 6, NULL, AP_A);
    root.uplink = true;
    assert(mesh_agent_next(&root, 51000).act == MESH_DO_WARN && !agent_failures(&root, AP_A, 51000));
    pass_on(&told_node, &root, 52000, 0);  // which it then corrects
    assert(!agent_failures(&root, AP_A, 52000) && root.warn);
    pass_on(&root, &told_node, 52000, 0);
    assert(!agent_failures(&told_node, AP_A, 52000));
    // Nodes that know nothing of the kind have nothing to tell.
    mesh_agent_t blank = {.id = {2}};
    mesh_agent_up(&blank, 1000, 6, AP_B, AP_B);
    assert(!blank.warn);
    // News from before an access point worked again is out of date, and the
    // root tells the node that brings it. The same failure, with its age
    // rounded and late, is no news either.
    mesh_agent_t keeper = {.id = {3}, .role = ROLE_ROOT, .channel = 6, .online_at = 1, .served_at = 2};
    memcpy(keeper.bssid, AP_A, 6);
    agent_fail(&keeper, AP_B, 100000, true);
    agent_forget(&keeper, AP_B, 200000);
    mesh_agent_failed(&keeper, 300000, AP_B, 2, 150000);
    assert(!agent_failures(&keeper, AP_B, 300000) && keeper.warn);
    keeper.warn = false;
    mesh_agent_failed(&keeper, 300000, AP_B, 1, 50000);  // since then
    assert(agent_failures(&keeper, AP_B, 300000) == 1 && keeper.warn);
    keeper.warn = false;
    mesh_agent_failed(&keeper, 301500, AP_B, 1, 51000);
    assert(!keeper.warn);
    // A member keeps what it knows of the time after the news.
    mesh_agent_t later_node = {.role = ROLE_MEMBER};
    mesh_agent_failed(&later_node, 10000, AP_B, 0, 1000);
    mesh_agent_failed(&later_node, 20000, AP_B, 1, 12000);
    assert(!agent_failures(&later_node, AP_B, 20000));
    mesh_agent_failed(&later_node, 30000, AP_B, 1, 0);
    mesh_agent_failed(&later_node, 31000, AP_B, 0, 2000);
    assert(agent_failures(&later_node, AP_B, 31000) == 1);
    // But a mesh that is online through an access point for a minute proves
    // that it works, even if the news of that has been lost.
    mesh_agent_t proven = {.id = {4}, .role = ROLE_MEMBER, .phase = PHASE_WAIT, .root = {1}, .save_at = INT64_MAX,
                           .at = INT64_MAX, .mesh_is_offline = true};
    memcpy(proven.bssid, AP_B, 6);
    agent_fail(&proven, AP_B, 1000, true);
    mesh_agent_next(&proven, 2000);
    proven.mesh_is_offline = false;
    for (int64_t t = 3000; t < 3000 + MESH_SAVE_MS; t += 1000) mesh_agent_next(&proven, t);
    assert(agent_failures(&proven, AP_B, 2999 + MESH_SAVE_MS) == 1);
    mesh_agent_next(&proven, 3000 + MESH_SAVE_MS);
    assert(!agent_failures(&proven, AP_B, 3000 + MESH_SAVE_MS));
    // Not what the root has told since: its nodes see the mesh go offline only
    // a little later.
    mesh_agent_failed(&proven, 20000 + MESH_SAVE_MS, AP_B, 1, 0);
    for (int64_t t = 20000 + MESH_SAVE_MS; t < 30000 + 2 * MESH_SAVE_MS; t += 1000) mesh_agent_next(&proven, t);
    assert(agent_failures(&proven, AP_B, 30000 + 2 * MESH_SAVE_MS) == 1);
    // A root that connects again still tells what it has just learned.
    mesh_agent_t relay = {.id = {5}, .role = ROLE_ROOT, .channel = 6, .online_at = 1, .served_at = 2};
    memcpy(relay.bssid, AP_A, 6);
    mesh_agent_failed(&relay, 5000, AP_B, 1, 0);
    mesh_agent_up(&relay, 5100, 6, NULL, AP_A);
    assert(relay.warn);
    // Records give way in this order: an empty one, news that an access point
    // works, the oldest failure; never that of the router in use.
    mesh_agent_t full = {.role = ROLE_MEMBER};
    memcpy(full.bssid, aps[0], 6);
    agent_fail(&full, aps[0], 100, true);
    mesh_agent_failed(&full, 2000, aps[1], 0, 0);
    agent_fail(&full, aps[2], 3000, true);
    agent_fail(&full, aps[3], 4000, true);
    assert(agent_entry(&full, aps[0]) && !agent_entry(&full, aps[1]) && agent_entry(&full, aps[2]));
    const uint8_t newest[6] = {8, 9};
    agent_fail(&full, newest, 5000, true);
    assert(agent_entry(&full, aps[0]) && !agent_entry(&full, aps[2]) && agent_entry(&full, aps[3]));
    mesh_agent_failed(&full, 6000, aps[1], 0, 0);  // news of a working one does not take its place
    assert(!agent_entry(&full, aps[1]) && agent_entry(&full, newest));
    // Whether its own router leads nowhere a root finds out itself, on trial
    // if a node knows of failures; then it tells them.
    mesh_agent_t judge = {.id = {6}, .home = {.channel = 11}};
    mesh_agent_boot(&judge, 0);
    mesh_agent_up(&judge, 10000, 11, NULL, AP_B);
    mesh_agent_failed(&judge, 11000, AP_B, 2, 60000);
    assert(!judge.warn && agent_failures(&judge, AP_B, 11000) == 2);
    assert(mesh_agent_next(&judge, 11250).act == MESH_DO_TAKE_OVER && judge.trial_until);
    judge.uplink = true;
    assert(mesh_agent_next(&judge, 12000).act == MESH_DO_HAND_BACK);
    assert(mesh_agent_next(&judge, 12250).act == MESH_DO_WARN && !agent_failures(&judge, AP_B, 12250));

    // A root that does not reach the server through its router goes on without
    // it, but stays connected: once the server answers, the mesh is online.
    mesh_agent_t r = {.id = {6}, .home = {.channel = 11}};
    memcpy(r.home.bssid, AP_A, 6);
    mesh_agent_boot(&r, 0);
    mesh_agent_up(&r, 10000, 11, NULL, AP_B);
    assert(r.role == ROLE_ROOT && r.attached);
    assert(mesh_agent_next(&r, 9000 + MESH_UPLINK_MS).act == MESH_DO_NOTHING);
    assert(mesh_agent_next(&r, 10000 + MESH_UPLINK_MS).act == MESH_DO_TAKE_OVER && r.role == ROLE_OFFLINE);
    assert(r.attached && agent_failures(&r, AP_B, 10000 + MESH_UPLINK_MS) == 1);
    assert(mesh_agent_next(&r, 56000).act == MESH_DO_WARN && !r.warn);  // and tells its nodes, which then
    mesh_agent_t told = {.role = ROLE_MEMBER};                          // do not try it either
    pass_on(&r, &told, 56000, 0);
    assert(agent_failures(&told, AP_B, 56000) == 1);
    r.phase = PHASE_PROBED;  // it stays with that router while it knows no better one
    survey_add_router(&r.survey, AP_B, 11, -60);
    assert(mesh_agent_next(&r, 58000).act == MESH_DO_NOTHING && r.attached);
    // It tells them once more, for nodes that have missed it, then every 10
    // minutes, for nodes that join later. The failure does not wear off
    // meanwhile.
    int64_t retold = 56000 + MESH_RETELL_MS;
    for (int64_t t = 59000; t < retold + MESH_RENEW_MS; t += 1000)
        assert((mesh_agent_next(&r, t).act == MESH_DO_WARN) == (t == retold) && r.attached);
    assert(mesh_agent_next(&r, retold + MESH_RENEW_MS).act == MESH_DO_WARN);
    assert(agent_failures(&r, AP_B, 54999 + MESH_RENEW_MS + MESH_DISTRUST_MS) == 1);
    int64_t back = retold + MESH_RENEW_MS + 1000;
    r.uplink = true;
    assert(mesh_agent_next(&r, back).act == MESH_DO_HAND_BACK && r.role == ROLE_ROOT);
    // That router has led to the server, so it is fine again, for the nodes,
    // too, and home now.
    assert(mesh_agent_next(&r, back + 1000).act == MESH_DO_WARN && !agent_find(&r, AP_B));
    pass_on(&r, &told, back + 1000, 0);
    assert(!agent_failures(&told, AP_B, back + 1000));
    assert(mesh_agent_next(&r, back + 1000 + MESH_RETELL_MS).act == MESH_DO_WARN);  // that, too, once more
    assert(mesh_agent_next(&r, back + MESH_SAVE_MS).act == MESH_DO_SAVE && !memcmp(r.home.bssid, AP_B, 6));
    // The server may restart without that counting against the router at once.
    r.uplink = false;
    assert(mesh_agent_next(&r, back - 1 + MESH_SAVE_MS + MESH_SERVER_MS).act == MESH_DO_NOTHING);
    assert(mesh_agent_next(&r, back + MESH_SAVE_MS + MESH_SERVER_MS).act == MESH_DO_TAKE_OVER);
    assert(agent_failures(&r, AP_B, back + MESH_SAVE_MS + MESH_SERVER_MS) == 1);
    // A router that drops the root before it has reached the server has
    // failed, perhaps only for this node.
    mesh_agent_t kicked = {.id = {6}, .home = {.channel = 11}};
    mesh_agent_boot(&kicked, 0);
    mesh_agent_up(&kicked, 10000, 11, NULL, AP_B);
    assert(mesh_agent_down(&kicked, 30000, true).act == MESH_DO_TAKE_OVER && agent_failures(&kicked, AP_B, 30000) == 1);
    assert(mesh_agent_next(&kicked, 31000).act != MESH_DO_WARN);
    // Where one has failed, the mesh does not look online meanwhile, but the
    // router has the usual time to show that it works. That is no failure yet.
    uint8_t tries = kicked.tries;
    assert(mesh_agent_up(&kicked, 40000, 11, NULL, AP_B).act == MESH_DO_HAND_BACK);
    assert(mesh_agent_next(&kicked, 40250).act == MESH_DO_TAKE_OVER && kicked.attached && kicked.tries == tries);
    for (int64_t t = 40500; t < 39999 + MESH_UPLINK_MS; t += 250) assert(mesh_agent_next(&kicked, t).act != MESH_DO_WARN);
    assert(agent_failures(&kicked, AP_B, 39999 + MESH_UPLINK_MS) == 1);
    kicked.uplink = true;
    assert(mesh_agent_next(&kicked, 39999 + MESH_UPLINK_MS).act == MESH_DO_HAND_BACK);
    assert(mesh_agent_next(&kicked, 40000 + MESH_UPLINK_MS).act != MESH_DO_WARN && !agent_find(&kicked, AP_B));
    // One that drops it after that has not failed.
    assert(mesh_agent_down(&kicked, 100000, true).act == MESH_DO_TAKE_OVER && !agent_find(&kicked, AP_B));
    // Without the server by the end of the trial it has led nowhere, which all
    // nodes learn.
    kicked.uplink = false;
    agent_fail(&kicked, AP_B, 100000, false);
    mesh_agent_up(&kicked, 110000, 11, NULL, AP_B);
    assert(mesh_agent_next(&kicked, 110250).act == MESH_DO_TAKE_OVER);
    assert(mesh_agent_next(&kicked, 110000 + MESH_UPLINK_MS).act == MESH_DO_WARN);
    assert(agent_failures(&kicked, AP_B, 110000 + MESH_UPLINK_MS) == 2);
    // A drop during the trial counts, too.
    mesh_agent_up(&kicked, 200000, 11, NULL, AP_B);
    mesh_agent_next(&kicked, 200250);
    mesh_agent_down(&kicked, 210000, true);
    assert(agent_failures(&kicked, AP_B, 210000) == 3 && !kicked.trial_until);
    // A root that has never reached the server does not save the channel.
    mesh_agent_t never = {.id = {6}, .home = {.channel = 11}};
    mesh_agent_boot(&never, 0);
    mesh_agent_up(&never, 10000, 6, NULL, AP_B);
    never.uplink = true;  // only for a moment
    mesh_agent_next(&never, 11000);
    never.uplink = false;
    for (int64_t t = 12000; t < 10000 + MESH_SERVER_MS; t += 1000) assert(mesh_agent_next(&never, t).act != MESH_DO_SAVE);
    never = (mesh_agent_t){.id = {6}, .home = {.channel = 11}};
    mesh_agent_boot(&never, 0);
    mesh_agent_up(&never, 10000, 6, NULL, AP_B);
    for (int64_t t = 11000; t <= 10000 + 2 * MESH_SAVE_MS; t += 1000) mesh_agent_next(&never, t);
    assert(never.role == ROLE_OFFLINE && never.home.channel == 11);

    // The stack may make a node root of a mesh that cannot connect to the
    // router. The node does not take that for a mesh to join.
    mesh_agent_t own = {.id = {4}, .home = {.channel = 11}, .known = true, .phase = PHASE_SURVEY, .listened = 0xFFFE};
    survey_add_mesh(&own.survey, own.id, 11, -40, 5, true);
    mesh_agent_next(&own, 1000);
    assert(own.phase == PHASE_ELECT);

    // The last root leads at once, a node without routes only after the others.
    for (int i = 0; i < 256; i++) {
        mesh_agent_t n = {.id = {1, 2, 3, 4, 5, i}, .was_root = true, .has_routes = true};
        assert(mesh_lead_delay(&n) == 0);
        n.was_root = false;
        int64_t with = mesh_lead_delay(&n);
        n.has_routes = false;
        assert(with >= 2 * MESH_LEAD_SLOT_MS && with < mesh_lead_delay(&n));
        assert(mesh_lead_delay(&n) < MESH_PATIENCE_MS * 3);
    }

    // A mesh without a free place is known, but not one to join.
    survey_clear(&s);
    survey_add_mesh(&s, r1, 6, MESH_FULL_RSSI, 9, true);
    assert(s.mesh_count == 1 && !survey_best_mesh(&s, MESH_JOIN_RSSI, NULL));
    survey_add_mesh(&s, r1, 6, -84, 9, true);
    assert(survey_best_mesh(&s, MESH_JOIN_RSSI, NULL)->rssi == -84);

    // Told that a better mesh is on the same channel, a member looks for it.
    // If it then loses its own mesh, it waits for the other one, not for what
    // is left of its own, and tells the stack how weak it is.
    mesh_agent_t n = {.id = {7}};
    assert(mesh_agent_boot(&n, 0).act == MESH_DO_START);
    mesh_agent_up(&n, 1000, 11, r1, AP_A);
    mesh_agent_hint(&n, 2000, 11, true);
    assert(mesh_agent_next(&n, 2000).act == MESH_DO_LISTEN && n.phase == PHASE_EVIDENCE);
    survey_add_mesh(&n.survey, r2, 11, -75, 9, true);
    assert(mesh_agent_next(&n, 3300).act == MESH_DO_HINT);
    assert(mesh_agent_down(&n, 5000, false).act == MESH_DO_LISTEN && n.phase == PHASE_YIELD);
    assert(!n.survey.mesh_count);
    survey_add_mesh(&n.survey, r1, 11, -40, 3, true);
    assert(mesh_agent_next(&n, 6300).act == MESH_DO_LISTEN);
    survey_add_mesh(&n.survey, r2, 11, -75, 9, true);
    mesh_task_t join = mesh_agent_next(&n, 7600);
    assert((join.act == MESH_DO_SEARCH || join.act == MESH_DO_START) && join.rssi == -75);
    // Without such a hint the stack looks for another parent by itself.
    mesh_agent_up(&n, 100000, 11, r2, AP_A);
    assert(mesh_agent_down(&n, 200000, false).act == MESH_DO_NOTHING && n.phase == PHASE_WAIT);

    // A root that joins another mesh is a member at once, although the stack
    // still names the old root.
    mesh_agent_up(&n, 300000, 11, NULL, AP_A);
    assert(n.role == ROLE_ROOT && !memcmp(n.root, n.id, 6));
    mesh_agent_up(&n, 400000, 11, n.id, AP_A);
    assert(n.role == ROLE_MEMBER && !mesh_addr_set(n.root));
    mesh_agent_root(&n, r1);
    assert(!memcmp(n.root, r1, 6));

    // A root that loses the router in the middle of a merge forgets about that.
    mesh_agent_up(&n, 500000, 11, NULL, AP_A);
    n.merge_to = 6;
    n.release = true;
    assert(mesh_agent_down(&n, 501000, true).act == MESH_DO_TAKE_OVER && !n.merge_to && !n.release);

    // A request to give up a mesh that it is leaving anyway does not count for
    // the next one.
    mesh_agent_t leaver = {.id = {3}, .role = ROLE_OFFLINE, .phase = PHASE_CHECK, .channel = 11, .nodes = 1,
                           .at = INT64_MAX};
    survey_add_mesh(&leaver.survey, r1, 11, -60, 5, true);
    mesh_agent_hint(&leaver, 1000, 11, true);
    assert(leaver.release && mesh_agent_next(&leaver, 1000).act == MESH_DO_START && !leaver.release && !leaver.merge_to);

    // One that gave way to another root looks for that mesh. So does a member,
    // even if the stack has just chosen it as the next root.
    mesh_agent_up(&n, 600000, 11, NULL, AP_A);
    assert(mesh_agent_down(&n, 601000, false).act == MESH_DO_NOTHING && n.role == ROLE_SEEK);
    mesh_agent_up(&n, 700000, 11, r1, AP_A);
    assert(mesh_agent_down(&n, 701000, true).act == MESH_DO_NOTHING && n.role == ROLE_SEEK);

    // What a member saw of the router in one outage does not count in the next.
    mesh_agent_t member = {.id = {9}, .role = ROLE_MEMBER, .root = {1}, .save_at = INT64_MAX,
                           .pick = {.channel = 6}, .refused = 3};
    assert(mesh_agent_next(&member, 1000000).act == MESH_DO_NOTHING && !member.pick.channel && !member.refused);
    member.mesh_is_offline = true;
    assert(mesh_agent_next(&member, 1000000 + MESH_CHECK_MS - 1).act == MESH_DO_NOTHING);
    assert(mesh_agent_next(&member, 1000000 + 2 * MESH_CHECK_MS).act == MESH_DO_PROBE);

    // An offline root gives up its mesh on request, but not time after time.
    mesh_agent_t lead = {.id = {8}, .home = {.channel = 11}, .role = ROLE_OFFLINE, .channel = 11, .nodes = 3,
                         .at = INT64_MAX, .check_at = INT64_MAX};
    mesh_agent_hint(&lead, 1000, 11, true);
    assert(mesh_agent_next(&lead, 1000).mode == MESH_QUIET && lead.phase == PHASE_YIELD);
    lead.role = ROLE_OFFLINE;  // nobody came
    lead.phase = PHASE_WAIT;
    lead.at = INT64_MAX;
    mesh_agent_hint(&lead, 60000, 11, true);
    assert(mesh_agent_next(&lead, 60000).act == MESH_DO_NOTHING);
    mesh_agent_hint(&lead, 1000 + MESH_RELEASE_MS, 11, true);
    assert(mesh_agent_next(&lead, 1000 + MESH_RELEASE_MS).mode == MESH_QUIET);

    // Nonsense from flash falls back to the default channel.
    mesh_agent_t broken = {.home = {.channel = 14, .bssid = {1}}};
    assert(mesh_agent_boot(&broken, 0).channel == MESH_DEFAULT_CHANNEL && !broken.home.bssid[0]);
    // So does nothing at all, and such a node looks around before it starts.
    mesh_agent_t fresh = {.id = {5}};
    assert(mesh_agent_boot(&fresh, 0).mode == MESH_QUIET && mesh_agent_next(&fresh, 0).act == MESH_DO_PROBE);
    // It takes a good access point rather than one on the default channel, but
    // only after it has looked for a mesh for a while.
    int looks = 0;
    for (int64_t t = 0;; t += 1000) {
        mesh_task_t task = mesh_agent_next(&fresh, t);
        if (task.act == MESH_DO_START) {
            assert(task.channel == 1 && !memcmp(task.bssid, AP_A, 6) && task.mode == MESH_NORMAL && t >= MESH_LOOK_MS);
            break;
        }
        looks += task.act == MESH_DO_PROBE;
        if (looks < 2) survey_add_router(&fresh.survey, AP_A, 1, -66);  // later probes get lost
        survey_add_router(&fresh.survey, AP_B, MESH_DEFAULT_CHANNEL, -88);
        assert(t < 2 * MESH_LOOK_MS);
    }
    assert(looks >= 2);
    mesh_agent_t known = {.id = {5}, .home = {.channel = 4}};
    assert(mesh_agent_boot(&known, 0).mode == MESH_NORMAL && mesh_agent_next(&known, 0).act == MESH_DO_NOTHING);
}

// ====================
// Simulated network
// ====================

#define NODES 14
#define APS 2
#define TICK 250
#define CHILDREN 6
#define CONNECT_RSSI -85  // probes still hear an access point that is too weak for this

typedef struct {
    double x, y;
    bool up;
    bool refuses;  // answers probes, but lets nobody connect
    bool dead_end;  // lets roots connect, but leads nowhere: no connection to the server
    int kicks;      // drops roots so many ms after they have connected, if they have not reached the server
    uint8_t channel;
    const uint8_t* bssid;
} ap_t;

typedef struct {
    mesh_agent_t agent;
    double x, y;
    bool on;
    int64_t boot_at;
    // Mesh stack
    mesh_mode_t mode;
    uint8_t channel, pinned[6];
    bool searching, is_root, fixed, reported;
    int parent, ap, connect_to;
    int64_t search_at, search_since, connect_at, broken_since, found_at;
    int64_t joined_at;    // root: connected to its access point
    int64_t session_at;   // root: from then on the server answers, if it is there
    int64_t stale_until;  // root: its session has not noticed yet that the server is gone
    int limit, limit_step;  // weakest parent accepted at first, ms until 5 dB less
    bool fixed_now, fixed_before;  // root: .fixed as its nodes come to see it,
    int64_t fixed_since;           // through beacons, a second later per layer
    int64_t yields_until;   // gave way to another root
    // Task in progress
    mesh_task_t task;
    int64_t busy_until;
    int64_t alone_since;  // without a mesh
    int64_t alone_ms;
    int losses;
} node_t;

#ifdef OLD
#define RSSI_OF(t) 0
#else
#define RSSI_OF(t) (t)->rssi
#endif
static node_t node[NODES];
static ap_t ap[APS];
static double wall[NODES][NODES + APS];
static int64_t now;
static bool strict, wide, verbose;
static bool roots_report = true;  // older firmware does not

/* A root that is connected through its access point to the server: a new
 * MQTT session after every connection to the access point takes a while. One
 * that goes on takes a while to notice that the server is gone. */
static bool uplink(int i) {
    const node_t* n = &node[i];
    return n->on && n->is_root && n->ap >= 0 && now >= n->session_at && (!ap[n->ap].dead_end || now < n->stale_until);
}

// Not rand(): the same seeds must build the same networks everywhere.
static uint64_t random_state;
static double frand(void) {
    random_state ^= random_state << 13;
    random_state ^= random_state >> 7;
    random_state ^= random_state << 17;
    return (random_state >> 11) / 9007199254740992.0;
}
static int between(int low, int high) { return low + (int)(frand() * (high - low)); }

static int loss(double dx, double dy, double obstacle) {
    double d = sqrt(dx * dx + dy * dy);
    return (int)(-38 - 28 * log10(d < 1 ? 1 : d) - obstacle);
}
static int heard(int i, int j) {
    return loss(node[i].x - node[j].x, node[i].y - node[j].y, i < j ? wall[i][j] : wall[j][i]);
}
static int ap_heard(int i, int k) {
    return loss(node[i].x - ap[k].x, node[i].y - ap[k].y, wall[i][NODES + k]);
}

/* The root a node is connected to, or -1. */
static int root_of(int i) {
    for (int hops = 0; hops <= NODES; hops++) {
        if (i < 0 || !node[i].on) return -1;
        if (node[i].is_root) return i;
        int up = node[i].parent;
        if (up < 0 || !node[up].on || node[up].channel != node[i].channel) return -1;
        i = up;
    }
    return -1;
}
static int layer(int i) {
    int depth = 1;
    while (!node[i].is_root && depth < NODES) i = node[i].parent, depth++;
    return depth;
}
static int size_of(int root) {
    int count = 0;
    for (int i = 0; i < NODES; i++) count += root_of(i) == root;
    return count;
}
static int children(int i) {
    int count = 0;
    for (int j = 0; j < NODES; j++) count += node[j].on && node[j].parent == i;
    return count;
}
static bool below(int i, int ancestor) {
    for (int hops = 0; i >= 0 && hops <= NODES; hops++, i = node[i].parent)
        if (i == ancestor) return true;
    return false;
}

/* Whether a node sees its root as fixed: a change travels down the tree with
 * the beacons, about a second per layer. */
static bool root_fixed_seen(int i, int root) {
    const node_t* r = &node[root];
    return now - r->fixed_since >= 1000LL * (layer(i) - 1) ? r->fixed_now : r->fixed_before;
}

/* The tree has at most MESH_LAYERS layers, so a node may hear only nodes that take
 * no children. No rule of the agent can change that. */
static bool out_of_reach(int i) {
    bool hears = false;
    for (int j = 0; j < NODES; j++) {
        if (j == i || root_of(j) < 0 || heard(i, j) < MESH_JOIN_RSSI) continue;
        if (layer(j) < MESH_LAYERS && children(j) < CHILDREN) return false;
        hears = true;
    }
    return hears;
}

static void say(int i, const char* what, int value) {
    if (verbose) printf("%8.1f node %2d ch %2d %s %d\n", now / 1000.0, i, node[i].channel, what, value);
}

static void begin(int i, mesh_task_t task);

/* The stack starts with parents of -50 dBm and lowers that by 5 dB after every
 * 5 scans that hear a node of the mesh. Each search starts over. */
static void stack_search(int i, int rssi) {
    node_t* n = &node[i];
    n->searching = true;
    n->search_since = now;
    n->search_at = now + between(1000, 4000);
    n->limit = rssi && rssi - 5 < -50 ? rssi - 5 : -50;
    n->limit_step = between(2500, 6000);
}

static void report_up(int i, int ap_index) {
    node_t* n = &node[i];
    int root = root_of(i);
    if (root < 0) return;
    n->searching = false;
    n->reported = true;
    n->broken_since = 0;
    int via = ap_index >= 0 ? ap_index : node[root].ap;
    if (root == i) {
        n->joined_at = now;
        n->session_at = now + between(1500, 12000);
        n->stale_until = 0;
    }
    begin(i, mesh_agent_up(&n->agent, now, n->channel, root == i ? NULL : node[root].agent.id, via >= 0 ? ap[via].bssid : NULL));
    say(i, "joined the mesh of", root);
}

static void report_down(int i, bool as_root) {
    node[i].reported = false;
    node[i].losses++;
    say(i, as_root ? "lost the router" : "lost its parent", 0);
    begin(i, mesh_agent_down(&node[i].agent, now, as_root));
}

/* Disconnects the children, too; they notice it a little later. */
static void stack_stop(int i) {
    node_t* n = &node[i];
    for (int j = 0; j < NODES; j++)
        if (node[j].parent == i && j != i) node[j].broken_since = node[j].broken_since ? node[j].broken_since : now - 4000;
    n->parent = n->ap = n->connect_to = -1;
    n->is_root = n->fixed = n->searching = n->reported = false;
    n->found_at = 0;
}

static int starts;

static void stack_start(int i, mesh_task_t* t) {
    node_t* n = &node[i];
    starts++;
    n->mode = t->mode;
    n->channel = t->channel;
    memcpy(n->pinned, t->bssid, 6);
    n->is_root = n->fixed = t->mode == MESH_LEAD;
    if (t->mode == MESH_NORMAL || t->mode == MESH_FOLLOW) {
        stack_search(i, RSSI_OF(t));
        n->found_at = now + between(800, 2500);
    }
    say(i, "started in mode", t->mode);
}

/* Results come at the end of a task, like the firmware's blocking calls. */
static void finish(int i) {
    node_t* n = &node[i];
    mesh_task_t t = n->task;
    n->task.act = MESH_DO_NOTHING;
    switch (t.act) {
        case MESH_DO_PROBE:
            for (int pass = 0; pass < 2 && (!n->agent.survey.router_count || !n->agent.known); pass++)
                for (int k = 0; k < APS; k++)
                    if (ap[k].up && ap_heard(i, k) >= -90 && frand() < 0.67)
                        survey_add_router(&n->agent.survey, ap[k].bssid, ap[k].channel, ap_heard(i, k));
            break;
        case MESH_DO_LISTEN:
            for (int j = 0; j < NODES; j++) {
                int root = j == i ? -1 : root_of(j);
                if (root < 0 || node[j].channel != t.channel || heard(i, j) < -92 || frand() < 0.1) continue;
                bool open = layer(j) < MESH_LAYERS && children(j) < CHILDREN;
                survey_add_mesh(&n->agent.survey, node[root].agent.id, t.channel, open ? heard(i, j) : MESH_FULL_RSSI,
                                size_of(root), !node[root].fixed);
                if (j == n->parent) mesh_agent_root(&n->agent, node[root].agent.id);
            }
            break;
        case MESH_DO_SEARCH:
            n->is_root = n->fixed = false;
            if (n->parent < 0) stack_search(i, RSSI_OF(&t));
            break;
        case MESH_DO_START: stack_start(i, &t); break;
        case MESH_DO_TAKE_OVER:
            n->fixed = true;
            n->connect_to = -1;
            break;
        case MESH_DO_MOVE:
            for (int j = 0; j < NODES; j++)  // subtrees of nodes that miss it stay behind
                if (j != i && root_of(j) == i && frand() < 0.15) node[j].broken_since = 1;
            for (int round = 0, old = n->channel; round < MESH_LAYERS; round++)
                for (int j = 0; j < NODES; j++)
                    if (j != i && node[j].on && node[j].channel == old && node[j].parent >= 0 &&
                        node[j].broken_since != 1 && (node[j].parent == i || node[node[j].parent].channel == t.channel) &&
                        below(j, i)) {
                        node[j].channel = t.channel;
                        mesh_agent_moved(&node[j].agent, now, t.channel);
                    }
            n->channel = t.channel;
            mesh_agent_moved(&n->agent, now, t.channel);
            say(i, "moved its mesh", t.channel);
            break;
        case MESH_DO_CONNECT:
            n->channel = t.channel;
            for (int k = 0; k < APS; k++)
                if (!memcmp(ap[k].bssid, t.bssid, 6)) n->connect_to = k;
            n->connect_at = now + between(800, 6000);
            break;
        case MESH_DO_HAND_BACK: n->fixed = false; break;
        case MESH_DO_WARN:
            if (n->agent.role == ROLE_MEMBER) {
                int root = root_of(i);
                if (root >= 0 && frand() < 0.9) pass_on(&n->agent, &node[root].agent, now, between(0, 1500));
                break;
            }
            for (int j = 0; j < NODES; j++)
                if (j != i && root_of(j) == i && frand() < 0.9) pass_on(&n->agent, &node[j].agent, now, between(0, 1500));
            break;
        case MESH_DO_HINT:
            say(i, "hints at", t.channel);
            for (int j = 0; j < NODES; j++) {
                bool to = n->is_root ? j != i && root_of(j) == i : root_of(i) == j;
                if (to && frand() < 0.95) mesh_agent_hint(&node[j].agent, now, t.channel, t.online);
            }
            break;
        default: break;
    }
}

static void begin(int i, mesh_task_t task) {
    if (task.act == MESH_DO_NOTHING) return;
    if (node[i].task.act != MESH_DO_NOTHING) finish(i);
    static const int duration[] = {[MESH_DO_PROBE] = 3000, [MESH_DO_LISTEN] = 1300, [MESH_DO_START] = 2600, [MESH_DO_MOVE] = 5000};
    node[i].task = task;
    node[i].busy_until = now + ((size_t)task.act < sizeof(duration) / sizeof(duration[0]) ? duration[task.act] : 0);
    if (task.act == MESH_DO_PROBE || task.act == MESH_DO_LISTEN)
        if (!node[i].reported) node[i].searching = false;
    if (task.act == MESH_DO_START) stack_stop(i);
    if (node[i].busy_until == now) finish(i);
}

static bool router_visible(int i, int* which) {
    node_t* n = &node[i];
    int best = -1;
    for (int k = 0; k < APS; k++) {
        if (!ap[k].up || ap[k].channel != n->channel || ap_heard(i, k) < -88) continue;
        if (mesh_addr_set(n->pinned) && memcmp(n->pinned, ap[k].bssid, 6) && now - n->search_since < 14000) continue;
        if (best < 0 || ap_heard(i, k) > ap_heard(i, best)) best = k;
    }
    *which = best;
    return best >= 0;
}

static void stack_step(int i) {
    node_t* n = &node[i];
    // A root connected to an access point that went away or changed channel.
    if (n->is_root && n->ap >= 0 && (!ap[n->ap].up || ap[n->ap].channel != n->channel)) {
        if (!n->broken_since) n->broken_since = now;
        if (now - n->broken_since > 6000) {
            n->ap = -1;
            n->broken_since = 0;
            report_down(i, true);
        }
        return;
    }
    if (n->is_root && n->ap >= 0 && ap[n->ap].kicks && now - n->joined_at >= ap[n->ap].kicks && !uplink(i)) {
        n->ap = -1;
        report_down(i, true);
        return;
    }
    if (n->connect_to >= 0 && now >= n->connect_at) {
        int k = n->connect_to;
        n->connect_to = -1;
        if (ap[k].up && !ap[k].refuses && ap[k].channel == n->channel && ap_heard(i, k) >= CONNECT_RSSI && frand() < 0.9) {
            n->ap = k;
            report_up(i, k);
        } else if (frand() < 0.5) {
            n->connect_to = k;
            n->connect_at = now + between(3000, 5000);
        }
        return;
    }
    if (n->parent >= 0) {
        bool broken = root_of(i) < 0 || n->broken_since == 1 || heard(i, n->parent) < -90;
        if (!broken) n->broken_since = 0;
        else if (!n->broken_since) n->broken_since = now;
        if (broken && now - n->broken_since > 5000) {
            n->parent = -1;
            n->broken_since = 0;
            stack_search(i, 0);
            if (n->reported) report_down(i, false);
        }
        return;
    }
    if (!n->searching || n->is_root) return;
    bool mesh_there = false;
    int best = -1;
    for (int j = 0; j < NODES; j++) {
        int root = j == i ? -1 : root_of(j);
        if (root < 0 || node[j].channel != n->channel || heard(i, j) < MESH_JOIN_RSSI) continue;
        mesh_there = true;
        int limit = n->limit - 5 * (int)((now - n->search_since) / n->limit_step);
        if (heard(i, j) < limit) continue;
        if (strict && node[root].fixed != (n->mode == MESH_FOLLOW)) continue;
        if (layer(j) >= MESH_LAYERS || children(j) >= CHILDREN || below(j, i)) continue;
        if (best < 0 || layer(j) < layer(best) || (layer(j) == layer(best) && heard(i, j) > heard(i, best))) best = j;
    }
    int k;
    bool router = n->mode == MESH_NORMAL && router_visible(i, &k);
    if (n->found_at && now >= n->found_at) {
        n->found_at = now + 24000;  // the stack starts over when it cannot connect
        if (mesh_there || router) mesh_agent_found(&n->agent, now);
    }
    if (now < n->search_at) return;
    if (best >= 0) {
        n->parent = best;
        report_up(i, -1);
    } else if (router && !mesh_there && now - n->search_since >= 6000 && now >= n->yields_until) {
        // The candidate with the best signal becomes root.
        for (int j = 0; j < NODES; j++) {
            int other;
            if (j == i || !node[j].on || !node[j].searching || node[j].parent >= 0 || node[j].channel != n->channel) continue;
            if (heard(i, j) < MESH_JOIN_RSSI || node[j].mode != MESH_NORMAL || !router_visible(j, &other)) continue;
            if (ap_heard(j, other) > ap_heard(i, k) || (ap_heard(j, other) == ap_heard(i, k) && j < i)) return;
        }
        if (ap[k].refuses || ap_heard(i, k) < CONNECT_RSSI) {  // the elected node tries in vain, then they vote again
            n->search_since = now;
            return;
        }
        n->is_root = true;
        n->fixed = false;
        n->ap = k;
        report_up(i, k);
    }
}

/* The router drops the root but stays on the air. */
static void drop_root(void) {
    for (int i = 0; i < NODES; i++)
        if (node[i].on && node[i].is_root && node[i].ap >= 0) {
            node[i].ap = -1;
            report_down(i, true);
        }
}

/* Nodes that take an access point for one that leads nowhere: any, or one
 * through which their root reaches the server. */
static int misled(bool any) {
    int count = 0;
    for (int i = 0; i < NODES; i++) {
        int root = root_of(i);
        for (int k = 0; node[i].on && k < MESH_FAILED_MAX; k++) {
            const router_failed_t* f = &node[i].agent.failed[k];
            if (!f->nowhere || !agent_counts(f, now)) continue;
            if (any || (root >= 0 && uplink(root) && !memcmp(f->bssid, ap[node[root].ap].bssid, 6))) {
                count++;
                break;
            }
        }
    }
    return count;
}

/* The server is gone behind access point k, or back. Sessions notice either
 * after a while. */
static void cut_server(int k, bool cut) {
    for (int i = 0; i < NODES; i++) {
        if (!node[i].on || !node[i].is_root || node[i].ap != k) continue;
        if (cut) node[i].stale_until = uplink(i) ? now + between(0, 180000) : 0;
        else node[i].session_at = now + between(1000, 11000);
    }
    ap[k].dead_end = cut;
}

/* The stack resolves two roots on the same access point by itself, if any of
 * their nodes hear each other: one gives way for a while. */
static void stack_conflicts(void) {
    for (int i = 0; i < NODES; i++)
        for (int j = 0; j < NODES; j++) {
            int a = root_of(i), b = root_of(j);
            if (a < 0 || b < 0 || a == b || node[a].ap < 0 || node[a].ap != node[b].ap) continue;
            if (node[a].fixed || node[b].fixed || heard(i, j) < MESH_JOIN_RSSI) continue;
            if (ap_heard(a, node[a].ap) > ap_heard(b, node[b].ap)) continue;
            node[a].is_root = false;
            node[a].ap = -1;
            node[a].yields_until = now + 30000;
            for (int c = 0; c < NODES; c++) if (node[c].parent == a) node[c].broken_since = now - 4000;
            stack_search(a, 0);
            report_down(a, false);
            return;
        }
}

static void power(int i, bool on) {
    node_t* n = &node[i];
    mesh_agent_t old = n->agent;
    n->on = on;
    n->task.act = MESH_DO_NOTHING;
    n->parent = n->ap = n->connect_to = -1;
    n->is_root = n->searching = n->reported = n->fixed = false;
    n->broken_since = n->found_at = 0;
    if (!on) return;
    // Only what is in flash survives.
    memset(&n->agent, 0, sizeof(n->agent));
    memcpy(n->agent.id, old.id, 6);
    n->agent.home = old.home;
    n->agent.was_root = old.was_root;
    n->agent.has_routes = old.has_routes;
    mesh_task_t start = mesh_agent_boot(&n->agent, now);
    n->alone_since = now;
    stack_start(i, &start);
}

static void run(int64_t ms) {
    for (int64_t end = now + ms; now < end; now += TICK) {
        if (now % MESH_REPORT_MS == 0 && roots_report)
            for (int i = 0; i < NODES; i++)
                for (int j = 0; j < NODES; j++) {
                    if (i == j || !node[i].on || !node[j].on || !node[i].is_root || !node[j].is_root) continue;
                    if (!uplink(i) || !uplink(j)) continue;  // reports go through the server
                    node[i].agent.nodes = size_of(i);
                    node[j].agent.nodes = size_of(j);
                    mesh_seen_t other = {.channel = node[j].channel, .nodes = mesh_agent_weight(&node[j].agent), .online = true};
                    memcpy(other.root, node[j].agent.id, 6);
                    mesh_agent_rival(&node[i].agent, now, &other);
                }
        if (now % 10000 == 0) stack_conflicts();
        for (int i = 0; i < NODES; i++)
            if (node[i].fixed != node[i].fixed_now) {
                node[i].fixed_before = node[i].fixed_now;
                node[i].fixed_now = node[i].fixed;
                node[i].fixed_since = now;
            }
        for (int i = 0; i < NODES; i++) {
            node_t* n = &node[i];
            if (n->boot_at && now >= n->boot_at) {
                n->boot_at = 0;
                power(i, true);
            }
            if (!n->on) continue;
            int root = root_of(i);
            if (root >= 0 || out_of_reach(i)) n->alone_since = 0;
            else if (!n->alone_since) n->alone_since = now;
            if (n->alone_since) n->alone_ms += TICK;
            if (n->task.act != MESH_DO_NOTHING && now >= n->busy_until) finish(i);
            stack_step(i);
            if (!n->on || n->task.act != MESH_DO_NOTHING) continue;
            root = root_of(i);
            n->agent.nodes = root == i ? size_of(i) : 0;
            n->agent.mesh_is_offline = root >= 0 && (root == i ? n->fixed : root_fixed_seen(i, root));
            if (root >= 0 && root != i && mesh_addr_set(node[root].agent.bssid))  // the router of the mesh
                memcpy(n->agent.bssid, node[root].agent.bssid, 6);
            n->agent.uplink = uplink(i);
            begin(i, mesh_agent_next(&n->agent, now));
        }
    }
}

/* Whether a node of this mesh hears one of another mesh that takes children. */
static bool could_merge(int root) {
    for (int i = 0; i < NODES; i++)
        for (int j = 0; root_of(i) == root && j < NODES; j++)
            if (root_of(j) >= 0 && root_of(j) != root && heard(i, j) >= MESH_MERGE_RSSI &&
                layer(j) < MESH_LAYERS && children(j) < CHILDREN) return true;
    return false;
}

/* The number of meshes, without those that find no place in the largest one. */
static int count_meshes(int* alone, bool* online) {
    int roots = 0, largest = -1;
    *alone = 0;
    *online = true;
    for (int i = 0; i < NODES; i++)
        if (root_of(i) == i && (largest < 0 || size_of(i) > size_of(largest))) largest = i;
    for (int i = 0; i < NODES; i++) {
        if (!node[i].on) continue;
        int root = root_of(i);
        *alone += root < 0 && !out_of_reach(i);
        if (root == i && (i == largest || could_merge(i))) {
            roots++;
            *online &= uplink(i);
        }
    }
    return roots;
}

/* Run until all nodes are in one mesh that is online or not as expected, and
 * stays so. Returns the seconds that took, or -1. */
static int settle(bool want_online, int limit_s) {
    int64_t start = now, good_since = -1;
    while (now - start < limit_s * 1000LL) {
        run(1000);
        int alone;
        bool online;
        bool good = count_meshes(&alone, &online) == 1 && !alone && online == want_online;
        if (!good) good_since = -1;
        else if (good_since < 0) good_since = now;
        if (good && now - good_since >= 180000) return (int)((good_since - start) / 1000);
    }
    return -1;
}

/* Every node reaches every other one within three hops over good links, and
 * some hear only one of the access points. */
static bool usable_layout(void) {
    int only[APS] = {0};
    for (int i = 0; i < NODES; i++) {
        bool a = ap_heard(i, 0) >= -80, b = ap_heard(i, 1) >= -80;
        only[0] += a && !b;
        only[1] += b && !a;
        int hops[NODES];
        for (int j = 0; j < NODES; j++) hops[j] = j == i ? 0 : 99;
        for (int round = 1; round <= 3; round++)
            for (int j = 0; j < NODES; j++)
                for (int k = 0; k < NODES; k++)
                    if (hops[j] == round - 1 && hops[k] > round && j != k && heard(j, k) >= -78) hops[k] = round;
        for (int j = 0; j < NODES; j++) if (hops[j] > 3) return false;
    }
    return !wide || (only[0] >= 2 && only[1] >= 2);
}

static void build(unsigned seed, bool fresh) {
    double width = wide ? 75 : 30, height = wide ? 22 : 18;
    random_state = seed * 0x9E3779B97F4A7C15u;
    for (int i = 0; i < 8; i++) frand();
    now = 1000000 + seed % 7 * TICK;
redraw:
    memset(node, 0, sizeof(node));
    for (int k = 0; k < APS; k++) {
        ap[k] = (ap_t){.x = k ? width * 0.8 : width * 0.2, .y = height / 2, .up = k == 0,
                       .channel = k ? 6 : 11, .bssid = k ? AP_B : AP_A};
    }
    for (int i = 0; i < NODES; i++) {
        node[i].x = frand() * width;
        node[i].y = frand() * height;
        node[i].agent.id[0] = 2;
        node[i].agent.id[4] = between(0, 256);
        node[i].agent.id[5] = i;
        node[i].parent = node[i].ap = -1;
        node[i].agent.has_routes = !fresh;
        if (!fresh) {
            node[i].agent.home.channel = 11;
            memcpy(node[i].agent.home.bssid, AP_A, 6);
        }
        for (int j = 0; j < NODES + APS; j++) wall[i][j] = frand() * 8;
        node[i].boot_at = now + between(1, 3000);
    }
    if (!usable_layout()) goto redraw;
}

typedef struct { const char* name; int worst, total, count; unsigned seed; bool wide, strict; } result_t;
static void record(result_t* r, int seconds, unsigned seed, int limit) {
    if (verbose) printf("=== %s: %d\n", r->name, seconds);
    if (seconds < 0 || seconds > limit) {
        int alone;
        bool online;
        int roots = count_meshes(&alone, &online);
        printf("%s, seed %u%s%s: %d s (limit %d), %d meshes, %d nodes alone, online=%d\n", r->name, seed,
               strict ? " strict" : "", wide ? " wide" : "", seconds, limit, roots, alone, online);
        for (int i = 0; i < NODES; i++)
            printf("  node %2d on=%d ch=%d root=%d role=%d phase=%d home=%d tries=%d\n", i, node[i].on, node[i].channel,
                   root_of(i), node[i].agent.role, node[i].agent.phase, node[i].agent.home.channel, node[i].agent.tries);
        exit(1);
    }
    r->total += seconds;
    r->count++;
    if (seconds > r->worst) *r = (result_t){r->name, seconds, r->total, r->count, seed, wide, strict};
}

/* Longest time any node has been without a mesh while running for ms. */
static int run_gap(int64_t ms) {
    int64_t gap = 0;
    for (int64_t end = now + ms; now < end;) {
        run(1000);
        for (int i = 0; i < NODES; i++)
            if (node[i].on && node[i].alone_since && now - node[i].alone_since > gap) gap = now - node[i].alone_since;
    }
    return (int)(gap / 1000);
}

/* Share of the time, in percent, that nodes are without a mesh. */
static int run_share(int64_t ms) {
    int64_t sum = 0;
    for (int i = 0; i < NODES; i++) node[i].alone_ms = 0;
    run(ms);
    for (int i = 0; i < NODES; i++) sum += node[i].alone_ms;
    return (int)(sum * 100 / (NODES * ms));
}

static void simulate(unsigned seed) {
    static result_t boot = {.name = "normal start"}, moved = {.name = "start after a channel change"},
                    follows = {.name = "channel change while running"}, gap = {.name = "  without a mesh meanwhile"},
                    outage = {.name = "router off: without a mesh"}, back = {.name = "router back on another channel"},
                    dark = {.name = "start without a router"}, light = {.name = "  router comes later"},
                    split = {.name = "new nodes, two access points"}, dies = {.name = "access point replaced by the other"},
                    updated = {.name = "devices updated one by one"},
                    dead_end = {.name = "its access point leads nowhere"}, kicks = {.name = "  and drops the root"},
                    locked = {.name = "its access point lets nobody in"},
                    cut = {.name = "server lost through the access point"},
                    away = {.name = "server away 3 h: % without a mesh"}, moves = {.name = "  channel changes meanwhile"},
                    restarts = {.name = "  restarts of the stack per node"},
                    returns = {.name = "  server back"}, distrust = {.name = "  nodes distrusting it later"},
                    drops = {.name = "root dropped 3 times: without a mesh"}, drops_end = {.name = "  after 3 minutes"}, refuses = {.name = "router refuses all: % without a mesh"},
                    accepts = {.name = "  router accepts again"}, misinformed = {.name = "  nodes told it leads nowhere"},
                    chaos = {.name = "random events, then quiet"};
    static result_t* all[] = {&boot, &moved, &follows, &gap, &outage, &back, &dark, &light, &split, &dies, &updated,
                              &dead_end, &kicks, &locked, &cut, &away, &moves, &restarts, &returns, &distrust, &drops,
                              &drops_end, &refuses, &accepts, &misinformed,
                              &chaos};
    if (!seed) {
        for (size_t i = 0; i < sizeof(all) / sizeof(all[0]); i++)
            printf("%-38s mean %3d s, worst %4d s (seed %u%s%s)\n", all[i]->name, all[i]->total / (all[i]->count | !all[i]->count),
                   all[i]->worst, all[i]->seed, all[i]->wide ? " wide" : "", all[i]->strict ? " strict" : "");
        return;
    }
    build(seed, false);
    record(&boot, settle(true, 900), seed, 180);
    // The access point changes channel without telling anybody.
    ap[0].channel = between(1, 11);
    int alone = run_gap(120000);
    record(&gap, alone, seed, 119);
    record(&follows, settle(true, 1800), seed, 600);
    // An outage: the mesh stays together, then follows the router again.
    run(90000);
    ap[0].up = false;
    record(&outage, run_gap(900000), seed, 110);
    int lone;
    bool online;
    if (count_meshes(&lone, &online) != 1 || lone || online) record(&outage, -1, seed, 0);
    ap[0].up = true;
    ap[0].channel = between(1, 12);
    record(&back, settle(true, 1800), seed, 600);

    build(seed, false);
    ap[0].channel = between(1, 11);
    record(&moved, settle(true, 1800), seed, 900);

    build(seed, false);
    ap[0].up = false;
    node[between(0, NODES)].agent.was_root = true;
    record(&dark, settle(false, 1800), seed, 600);
    ap[0].up = true;
    ap[0].channel = between(1, 12);
    record(&light, settle(true, 1800), seed, 900);

    // The case that used to split the mesh.
    build(seed, true);
    ap[1].up = true;
    record(&split, settle(true, 7200), seed, 3600);

    build(seed, false);
    record(&boot, settle(true, 900), seed, 180);
    run(90000);
    ap[0].up = false;
    ap[1].up = true;
    record(&dies, settle(true, 3600), seed, 1800);

    // Devices get this firmware one by one and know no channel at first. The
    // mesh is on one access point's channel, the default channel is the other's.
    build(seed, false);
    ap[0].channel = 1;
    ap[1].up = true;
    ap[1].channel = MESH_DEFAULT_CHANNEL;
    for (int i = 0; i < NODES; i++) node[i].agent.home.channel = 1;
    roots_report = false;
    record(&boot, settle(true, 900), seed, 180);
    for (int i = 0; i < NODES; i++) {
        if (node[i].is_root || between(0, 3)) continue;
        power(i, false);
        memset(&node[i].agent.home, 0, sizeof(mesh_home_t));
        node[i].agent.has_routes = false;
        node[i].boot_at = now + 60000;
        run(60000);
    }
    // A node that has found no free place may be on its own. That changes once
    // the root is updated, too.
    roots_report = true;
    record(&updated, settle(true, 1800), seed, 900);

    // The access point the mesh knows lets it connect but leads nowhere, or
    // lets nobody in, while another one on another channel works.
    build(seed, false);
    ap[0].dead_end = true;
    ap[1].up = true;
    ap[1].channel = between(1, 12);
    record(&dead_end, settle(true, 3600), seed, 1200);
    build(seed, false);
    ap[0].dead_end = true;
    ap[0].kicks = between(10, 44) * 1000;
    ap[1].up = true;
    ap[1].channel = between(1, 12);
    // Such a failure counts only for the node it happens to, which may be just
    // too far away. Every node that would try that access point learns by itself.
    record(&kicks, settle(true, 3600), seed, 2400);
    build(seed, false);
    ap[0].refuses = true;
    ap[1].up = true;
    ap[1].channel = between(1, 12);
    record(&locked, settle(true, 3600), seed, 1200);
    // A working mesh loses the server behind its access point.
    build(seed, false);
    ap[1].up = true;
    ap[1].channel = between(1, 12);
    record(&boot, settle(true, 900), seed, 180);
    run(between(60, 600) * 1000LL);
    for (int i = 0; i < NODES; i++)
        if (uplink(i)) cut_server(node[i].ap, true);
    record(&cut, settle(true, 3600), seed, 1500);
    // The server is away for a while. The mesh stays where it is, more or
    // less, and is online again soon after the server is back.
    build(seed, false);
    ap[1].up = true;
    ap[1].channel = between(1, 12);
    record(&boot, settle(true, 900), seed, 180);
    cut_server(0, true);
    cut_server(1, true);
    if (verbose) printf("=== server away, access points on %d and %d\n", ap[0].channel, ap[1].channel);
    int changes = 0, where = -1;
    int64_t away_ms = 0;
    starts = 0;
    for (int64_t end = now + 3 * 3600000; now < end;) {
        for (int i = 0; i < NODES; i++) node[i].alone_ms = 0;
        run(1000);
        for (int i = 0; i < NODES; i++) away_ms += node[i].alone_ms;
        int largest = -1;
        for (int i = 0; i < NODES; i++) if (root_of(i) == i && (largest < 0 || size_of(i) > size_of(largest))) largest = i;
        if (largest < 0 || size_of(largest) <= NODES / 2) continue;  // most nodes are on this channel
        changes += where >= 0 && node[largest].channel != where;
        where = node[largest].channel;
    }
    record(&away, (int)(away_ms * 100 / (NODES * 3 * 3600000LL)), seed, 5);
    record(&moves, changes, seed, 12);
    record(&restarts, starts / NODES, seed, 10);
    cut_server(0, false);
    cut_server(1, false);
    record(&returns, settle(true, 3600), seed, 120);
    run(35 * 60000LL);  // the nodes have learned that it works again
    record(&distrust, misled(false), seed, 0);

    // Short interruptions, hours apart, must not break up the mesh.
    build(seed, false);
    record(&boot, settle(true, 900), seed, 180);
    for (int i = 0; i < 3; i++) {
        run(between(60, 7200) * 1000LL);
        drop_root();
        record(&drops, run_gap(180000), seed, 100);
        record(&drops_end, settle(true, 1800), seed, 600);
    }
    // Somebody has changed the password. Buttons should work all the same.
    run(between(60, 7200) * 1000LL);
    ap[0].refuses = true;
    drop_root();
    record(&refuses, run_share(4 * 3600000LL), seed, 10);
    ap[0].refuses = false;
    record(&accepts, settle(true, 10000), seed, 6000);
    record(&misinformed, misled(true), seed, 0);  // refusing is not leading nowhere

    build(seed, false);
    ap[1].up = true;
    for (int event = 0; event < 25; event++) {
        run(between(1000, 150000));
        int which = between(0, APS), i = between(0, NODES);
        switch (between(0, 6)) {
            case 0: ap[which].up = !ap[which].up; break;
            case 1: ap[which].channel = between(1, 12); break;
            case 2: node[i].boot_at = now + between(1000, 60000); power(i, false); break;
            case 3: for (i = 0; i < NODES; i++) if (node[i].on && node[i].is_root) { node[i].boot_at = now + 90000; power(i, false); } break;
            case 4: for (i = 0; i < NODES; i++) { node[i].boot_at = now + between(1, 2000); power(i, false); } break;
            default: break;
        }
    }
    for (int i = 0; i < NODES; i++) if (!node[i].on && !node[i].boot_at) node[i].boot_at = now + 1;
    run(1000);
    ap[0].up = true;
    record(&chaos, settle(true, 7200), seed, 3600);
}

int main(int argc, char** argv) {
    test_rules();
    int seeds = argc > 1 ? atoi(argv[1]) : 25;
    int first = argc > 2 ? atoi(argv[2]) : 1;
    verbose = argc > 3;
    for (int pass = 0; pass < 4; pass++) {
        strict = pass & 1;  // whether a stack set up without a router joins only such a mesh, and vice versa
        wide = pass & 2;    // several hops, and no access point reaches all nodes
        for (int seed = first; seed < first + seeds; seed++) simulate(seed);
    }
    simulate(0);
    return 0;
}
