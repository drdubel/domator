const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { test } = require('node:test')
const { JSDOM } = require('jsdom')

const root = path.join(__dirname, '../..')
const script = name => fs.readFileSync(path.join(root, 'static/scripts', name), 'utf8')
const run = (dom, source) => vm.runInContext(source, dom.getInternalVMContext())
const payloads = ['<img src=x onerror="alert(1)">', '" autofocus onfocus="alert(1)', '&quot;<script>alert(1)</script>']
const NOW = 1800000000
// Card sizes from rcm-mesh.js.
const SIZES = { device: [216, 62], ghost: [216, 62], router: [164, 40], group: [204, 40] }

function meshPage({ hash = '', configured = true } = {}) {
    const dom = new JSDOM(fs.readFileSync(path.join(root, 'static/rcm.html'), 'utf8'),
        { url: `https://domator.example:8443/rcm${hash}`, runScripts: 'outside-only' })
    dom.window.setTimeout = () => 0
    dom.window.setInterval = () => 0
    dom.window.console = { log() {}, warn() {}, info() {}, error() {} }
    dom.window.jsPlumb = { ready() {} }
    run(dom, `${script('common.js')}\n${script('rcm.js')}\n${script('rcm-mesh.js')}\n
        var jsPlumbZooms = [];
        jsPlumbInstance = {
            draggable() {}, makeSource() {}, makeTarget() {}, repaintEverything() {}, revalidate() {},
            batch(callback) { callback() }, getAllConnections() { return [] }, setZoom(zoom) { jsPlumbZooms.push(zoom) }
        };
        wsManager.send = () => {};
        State.configurationVersion = ${configured ? 1 : 0};
        initPanning();`)
    return dom
}

function report(fields = {}) {
    return {
        parent: null, root: false, layer: 2, channel: 6, rssi: -60, heap: 90000, uptime: 7200, clicks: 1,
        firmware: 1765000000, disconnects: 0, low_heap: 0, peers: null, seen: NOW - 5, previous_parent: null,
        inferred: false, parent_changes: 0, moved: null, online: true, ...fields
    }
}

// Root 100 (relay) with relay 200 below it, switch 300 (a gateway) below
// that, and four remotes on the gateway.
const ROLES = {
    100: { type: 'relay8' }, 200: { type: 'relay16' }, 300: { type: 'switch', gateway: true, gateway_mac: '02:00:00:00:00:01' },
    401: { type: 'remote' }, 402: { type: 'remote' }, 403: { type: 'remote' }, 404: { type: 'remote' }, 500: { type: 'switch' }
}
function meshNodes(changes = {}) {
    return {
        100: report({ parent: 100, root: true, layer: 1, peers: 3, rssi: -48 }),
        200: report({ parent: 100 }),
        300: report({ parent: 200, layer: 3, rssi: -70 }),
        401: report({ parent: 300, layer: null, rssi: -50 }),
        402: report({ parent: 300, layer: null, rssi: -60 }),
        403: report({ parent: 300, layer: null, rssi: -75 }),
        404: report({ parent: 300, layer: null, rssi: -85 }),
        500: report({ parent: 100 }),
        ...changes
    }
}

function send(dom, nodes, extra = {}) {
    dom.window.meshMessage = {
        type: 'online_status', online_relays: [], online_switches: [], up_to_date_devices: {}, devices_rssi: {},
        root_id: 100, device_roles: ROLES, ping_times: { 100: 12.4, 200: 30 }, presence_states: {},
        mesh: { now: NOW, nodes }, ...extra
    }
    run(dom, 'wsManager.onMessage({data: JSON.stringify(meshMessage)})')
}

function name(dom, names) {
    dom.window.deviceNames = names
    run(dom, `for (const [id, value] of Object.entries(deviceNames)) {
        if (State.deviceRoles[id]?.type?.startsWith('relay') || ['100', '200'].includes(id)) relays[id] = { name: value }
        else switches[id] = { name: value }
    }`)
}

// Copied out of the page's realm, so deepEqual compares plain values.
const value = (dom, expression) => JSON.parse(run(dom, `JSON.stringify(${expression})`))
const positions = dom => value(dom, 'Object.fromEntries(MeshView.positions())')
const card = (dom, key) => dom.window.document.querySelector(`#mesh-canvas .mesh-node[data-key="${key}"]`)
const link = (dom, key) => dom.window.document.querySelector(`#mesh-canvas .mesh-link[data-child="${key}"]`)
const label = (dom, key) => dom.window.document.querySelector(`#mesh-canvas .mesh-link-label[data-child="${key}"]`)

function kindOf(dom, key) {
    const classes = card(dom, key).classList
    return ['router', 'group', 'ghost'].find(kind => classes.contains(`mesh-${kind}`)) || 'device'
}

function assertNoOverlaps(dom) {
    const boxes = Object.entries(positions(dom)).map(([key, { x, y }]) => {
        const [w, h] = SIZES[kindOf(dom, key)]
        return { key, left: x - w / 2, right: x + w / 2, top: y - h / 2, bottom: y + h / 2 }
    })
    for (const a of boxes) {
        for (const b of boxes) {
            if (a.key >= b.key) continue
            const apart = a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top
            assert.ok(apart, `cards ${a.key} and ${b.key} overlap`)
        }
    }
}

test('RCM mesh view shows stored names as text, in cards, tooltips and the details panel', () => {
    for (const value of payloads) {
        const dom = meshPage()
        try {
            name(dom, { 100: value, 200: value, 300: value, 500: value })
            run(dom, `setCanvasView('mesh')`)
            send(dom, meshNodes())
            run(dom, `MeshView.toggleDetails(true); MeshView.select('300')`)
            const doc = dom.window.document
            assert.equal(card(dom, '100').querySelector('.mesh-node-name').textContent, value)
            assert.equal(card(dom, '300').querySelector('.mesh-node-name').textContent, value)
            assert.equal(doc.querySelector('#mesh-selected h3').textContent, value)
            assert.equal(doc.querySelector('#mesh-list tr[data-key="300"] .mesh-row-name').textContent, value)
            link(dom, '300').dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
            assert.equal(doc.querySelector('.mesh-tooltip-title').textContent, `${value} → ${value}`)
            assert.equal(doc.getElementById('mesh-tooltip').hidden, false)
            assert.equal(doc.querySelectorAll('[onerror], [onfocus], [autofocus], #mesh-details script, #mesh-canvas script').length, 0)
        } finally { dom.window.close() }
    }
})

test('RCM mesh tree hangs every node below its parent, stacks a gateway\'s remotes and never overlaps cards', () => {
    const dom = meshPage()
    try {
        run(dom, `setCanvasView('mesh')`)
        send(dom, meshNodes())
        const at = positions(dom)
        assert.ok(at.router.y < at[100].y, 'the router is above the root')
        assert.ok(at[100].y < at[200].y && at[200].y < at[300].y)
        assert.equal(at[200].y, at[500].y, 'siblings share a row')
        // The root sits centred over its children.
        assert.equal(at[100].x, (at[200].x + at[500].x) / 2)
        // Four childless remotes stack in a column under their gateway.
        const remotes = [401, 402, 403, 404].map(id => at[id])
        assert.ok(remotes.every(pos => pos.x === remotes[0].x))
        assert.ok(remotes.every((pos, i) => !i || pos.y > remotes[i - 1].y))
        assert.ok(remotes[0].x > at[300].x)
        assertNoOverlaps(dom)
        // Every link runs from the child to its parent, coloured by the child's signal.
        assert.ok(link(dom, '100').classList.contains('mesh-link-uplink'))
        assert.ok(link(dom, '100').classList.contains('q-excellent'))
        assert.ok(link(dom, '300').classList.contains('q-fair'))
        assert.ok(link(dom, '404').classList.contains('q-poor'))
        assert.ok(link(dom, '401').classList.contains('mesh-link-espnow'))
        assert.equal(label(dom, '200').textContent, '-60 dBm')
        assert.match(link(dom, '200').querySelector('.mesh-link-line').getAttribute('d'), /^M[-\d.]+,[-\d.]+C/)
        assert.ok(card(dom, '100').classList.contains('mesh-root'))
        assert.match(card(dom, 'router').textContent, /Router · ch 6/)
        assert.equal(card(dom, '300').querySelector('.mesh-badge-gateway').hidden, false)
        assert.equal(card(dom, '200').querySelector('.mesh-badge-gateway').hidden, true)
        assert.equal(card(dom, '100').querySelector('.mesh-node-ping').textContent, '12 ms')
    } finally { dom.window.close() }
})

test('RCM mesh radial layout puts the root in the middle, the router above it and layers on rings', () => {
    const dom = meshPage()
    try {
        run(dom, `setCanvasView('mesh')`)
        send(dom, meshNodes())
        run(dom, `MeshView.setLayout('radial')`)
        const at = positions(dom)
        const distance = key => Math.hypot(at[key].x, at[key].y)
        assert.deepEqual(at[100], { x: 0, y: 0 })
        assert.equal(at.router.x, 0)
        assert.ok(at.router.y < 0)
        assert.ok(Math.abs(distance('200') - distance('500')) < 1e-6, 'one ring per layer')
        assert.ok(distance('300') > distance('200') && distance('401') > distance('300'))
        assert.match(link(dom, '200').querySelector('.mesh-link-line').getAttribute('d'), /^M[-\d.]+,[-\d.]+L/)
        assertNoOverlaps(dom)
        assert.equal(dom.window.localStorage.getItem('rcm_mesh_layout'), 'radial')
        assert.equal(dom.window.document.querySelector('#meshLayoutButton .btn-text').textContent, 'Radial')
        run(dom, `MeshView.toggleLayout()`)
        assert.ok(positions(dom).router.y < positions(dom)[100].y)
    } finally { dom.window.close() }
})

test('RCM mesh selection lights the way to the router and the subtree, and draws button routes', () => {
    const dom = meshPage()
    try {
        name(dom, { 100: 'Root relay', 200: 'Hall relay', 300: 'Gateway switch', 500: 'Porch switch' })
        run(dom, `connections[300] = { a: [{ relayId: 200, outputId: 'a' }], b: [{ relayId: 100, outputId: 'c' }] };
            connections[200] = { a: [{ relayId: 200, outputId: 'b' }] };
            setCanvasView('mesh')`)
        send(dom, meshNodes())
        run(dom, `MeshView.select('200')`)
        const doc = dom.window.document
        const lit = key => card(dom, key).classList.contains('mesh-lit')
        assert.ok(doc.getElementById('mesh-canvas').classList.contains('mesh-has-selection'))
        for (const key of ['router', '100', '200', '300', '401', '404']) assert.ok(lit(key), `${key} is lit`)
        assert.ok(!lit('500'), 'a sibling is dimmed')
        assert.ok(card(dom, '200').classList.contains('mesh-selected'))
        assert.ok(link(dom, '300').classList.contains('mesh-lit'))
        assert.ok(!link(dom, '500').classList.contains('mesh-lit'))
        assert.ok(label(dom, '300').classList.contains('mesh-lit') && !label(dom, '500').classList.contains('mesh-lit'))
        // Signal labels stay readable on top of the button routes.
        assert.deepEqual([...doc.querySelector('#mesh-canvas .mesh-links').children].map(layer => layer.getAttribute('class')),
            ['mesh-link-layer', 'mesh-route-layer', 'mesh-label-layer'])
        // Switch 300 drives relay 200: up to the root and back down. A relay's own buttons stay out.
        const routes = () => [...doc.querySelectorAll('.mesh-route')].map(path => `${path.dataset.key}:${path.classList.contains('mesh-route-up') ? 'up' : 'down'}`).sort()
        assert.deepEqual(routes(), ['200:down', '200:up', '300:up'])
        assert.match(doc.getElementById('mesh-selected').textContent, /Driven by\s*Gateway switch · 3 hops via Root relay/)
        assert.ok(doc.querySelectorAll('.mesh-route')[0].getAttribute('d'))
        run(dom, `MeshView.select('300')`)
        assert.deepEqual(routes(), ['200:down', '200:up', '300:up'])
        assert.match(doc.getElementById('mesh-selected').textContent, /Its buttons reach\s*Hall relay · 3 hops via Root relay\s*Root relay · 2 hops(?! via)/)
        assert.ok(card(dom, '200').classList.contains('mesh-route-end'))
        // Clicking empty canvas ends the selection.
        doc.getElementById('canvas-wrapper').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
        assert.ok(!doc.getElementById('mesh-canvas').classList.contains('mesh-has-selection'))
        assert.equal(doc.querySelectorAll('.mesh-route').length, 0)
        assert.equal(doc.getElementById('mesh-selected').hidden, true)
        // A click on a card selects it.
        card(dom, '500').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
        assert.ok(card(dom, '500').classList.contains('mesh-selected'))
    } finally { dom.window.close() }
})

test('RCM mesh view keeps the wiring canvas and the views keep their own zoom', () => {
    const dom = meshPage()
    try {
        run(dom, `createRelay(100, 'Relay', {}, 0, 0, 8); zoomLevel = 0.7; panX = 10; panY = 20; renderView(); saveCanvasView()`)
        const doc = dom.window.document
        const wiring = doc.getElementById('canvas')
        const cards = wiring.children.length
        assert.ok(cards > 0)
        run(dom, `setCanvasView('mesh')`)
        send(dom, meshNodes())
        assert.equal(doc.body.dataset.rcmView, 'mesh')
        assert.equal(dom.window.location.hash, '#mesh')
        assert.equal(doc.querySelector('[data-view-switch="mesh"]').getAttribute('aria-pressed'), 'true')
        assert.equal(wiring.children.length, cards)
        assert.ok(doc.getElementById('relay-100'))
        // Without a saved view the mesh is fitted into the viewport.
        const view = run(dom, '({ zoomLevel, panX, panY })')
        for (const { x, y } of Object.values(positions(dom))) {
            assert.ok(x * view.zoomLevel + view.panX > 0 && x * view.zoomLevel + view.panX < dom.window.innerWidth)
            assert.ok(y * view.zoomLevel + view.panY > 0 && y * view.zoomLevel + view.panY < dom.window.innerHeight)
        }
        // Zooming the mesh neither moves the wiring nor changes jsPlumb's zoom.
        run(dom, `jsPlumbZooms.length = 0; zoomAtPoint(1.5, 100, 100, true)`)
        assert.deepEqual(value(dom, 'jsPlumbZooms'), [])
        assert.deepEqual(JSON.parse(dom.window.localStorage.getItem('rcm_canvas_view')), { zoomLevel: 0.7, panX: 10, panY: 20 })
        const mesh = JSON.parse(dom.window.localStorage.getItem('rcm_mesh_view'))
        assert.equal(mesh.zoomLevel, run(dom, 'zoomLevel'))
        assert.equal(wiring.style.transform, 'translate3d(10px, 20px, 0) scale(0.7)')
        run(dom, `setCanvasView('connections')`)
        assert.deepEqual(value(dom, '[zoomLevel, panX, panY]'), [0.7, 10, 20])
        assert.deepEqual(value(dom, 'jsPlumbZooms'), [0.7])
        assert.equal(doc.body.dataset.rcmView, 'connections')
        assert.equal(dom.window.location.hash, '')
        assert.equal(wiring.children.length, cards)
        // Back in the mesh view, its own zoom returns.
        run(dom, `setCanvasView('mesh')`)
        assert.equal(run(dom, 'zoomLevel'), mesh.zoomLevel)
        // Arranging the wiring while the mesh is shown moves only the wiring's view.
        run(dom, `moveConnectionsView(0.3, 1, 2)`)
        assert.equal(run(dom, 'zoomLevel'), mesh.zoomLevel)
        run(dom, `setCanvasView('connections')`)
        assert.deepEqual(value(dom, '[zoomLevel, panX, panY]'), [0.3, 1, 2])
    } finally { dom.window.close() }
})

test('RCM opens the mesh view from /rcm#mesh and fits it once reports arrive', () => {
    const dom = meshPage({ hash: '#mesh' })
    try {
        const doc = dom.window.document
        assert.equal(doc.body.dataset.rcmView, 'mesh')
        assert.equal(run(dom, 'activeView'), 'mesh')
        assert.equal(run(dom, 'canvasElement.id'), 'mesh-canvas')
        send(dom, meshNodes())
        assert.ok(card(dom, '100'))
        const { zoomLevel, panX } = run(dom, '({ zoomLevel, panX })')
        const at = positions(dom)
        assert.ok(at[100].x * zoomLevel + panX > 0 && at[100].x * zoomLevel + panX < dom.window.innerWidth)
    } finally { dom.window.close() }
})

test('RCM mesh shows offline devices where they were, guessed gateways, unknown parents and warnings', () => {
    const dom = meshPage()
    try {
        name(dom, { 100: 'Root relay', 200: 'Hall relay', 300: 'Gateway switch', 500: 'Porch switch', 600: 'Old switch', 700: 'Far switch' })
        run(dom, `switches[401] = { name: 'Remote one' }`)
        run(dom, `setCanvasView('mesh'); MeshView.toggleDetails(true)`)
        send(dom, meshNodes({
            200: report({ parent: 100, rssi: -84, heap: 30000, uptime: 100, parent_changes: 4, previous_parent: 500, moved: NOW - 60 }),
            401: report({ parent: 300, layer: null, inferred: true }),
            402: report({ parent: null, layer: null }),
            500: report({ parent: 100, layer: 5 }),
            600: report({ parent: 500, online: false, seen: NOW - 600 }),
            650: report({ parent: 500, online: false }), // deleted from RCM
            700: report({ parent: 999, layer: 4 }) // its parent sends no reports
        }), { up_to_date_devices: { 100: true, 300: false } })
        const doc = dom.window.document
        // Offline, but known: greyed at its last place with a dotted link.
        assert.ok(card(dom, '600').classList.contains('mesh-offline'))
        assert.ok(link(dom, '600').classList.contains('mesh-link-offline'))
        assert.match(card(dom, '600').textContent, /seen 10 min ago/)
        assert.ok(positions(dom)[600].y > positions(dom)[500].y)
        assert.equal(card(dom, '650'), null)
        // A remote's gateway as Turbacz guessed it, and one it could not place.
        assert.ok(link(dom, '401').classList.contains('mesh-link-inferred'))
        assert.equal(card(dom, 'group-espnow').textContent, 'Via ESP-NOW · gateway unknown')
        assert.ok(link(dom, '402').classList.contains('mesh-link-group'))
        // A parent without reports appears by its MAC address.
        assert.match(card(dom, '999').textContent, /Not reporting\s*00:00:00:00:03:e7/)
        assert.ok(positions(dom)[700].y > positions(dom)[999].y)
        assertNoOverlaps(dom)
        const warnings = doc.getElementById('mesh-warnings').textContent
        for (const expected of [
            /Weak links \(below -80 dBm\)Hall relay-84 dBm to Root relay/,
            /Parents that send no reports00:00:00:00:03:e7parent of 1/,
            /Offline\s*Old switchseen 10 min ago/,
            /Deep in the mesh \(layer 5 of 6 or below\)Porch switchlayer 5/,
            /Changing parent oftenHall relay4 times in the last hour/,
            /Low free memoryHall relay29 kB free/,
            /Restarted in the last hourHall relay1 min ago/,
            /Older firmwareGateway switch/
        ]) assert.match(warnings, expected)
        assert.doesNotMatch(warnings, /split/)
        const about = key => doc.querySelector(`#mesh-list tr[data-key="${key}"] .mesh-row-about`).textContent
        assert.equal(about('600'), 'Switch · seen 10 min ago')
        assert.equal(about('300'), 'Switch · Gateway · older firmware')
        // Chips select their device.
        const chip = [...doc.querySelectorAll('.mesh-chip')].find(el => el.textContent.startsWith('Old switch'))
        chip.click()
        assert.ok(card(dom, '600').classList.contains('mesh-selected'))
        assert.match(doc.getElementById('mesh-selected').textContent, /Offline, last seen 10 min ago/)
        run(dom, `MeshView.select('200')`)
        const details = doc.getElementById('mesh-selected').textContent
        assert.match(details, /MAC00:00:00:00:00:c8/)
        assert.match(details, /Parent changes4 in the last hour/)
        assert.match(details, /Last moved1 min ago, from Porch switch/)
        assert.match(details, /Firmware2025-12-06 05:46/)
        run(dom, `MeshView.select('401')`)
        assert.match(doc.getElementById('mesh-selected').textContent, /Gateway switch \(assumed: the only enabled gateway\) over ESP-NOW/)
        // Two roots, each on its own channel: the mesh has split.
        send(dom, meshNodes({ 500: report({ parent: 500, root: true, layer: 1, channel: 11 }) }))
        const split = doc.getElementById('mesh-warnings').textContent
        assert.match(split, /The mesh has split: 2 roots/)
        assert.match(split, /Nodes on another channel than the root \(6\)Porch switchchannel 11/)
        assert.match(card(dom, 'router').textContent, /ch 6 \/ 11/)
        run(dom, `connections[500] = { a: [{ relayId: 200, outputId: 'a' }] }; MeshView.select('500')`)
        assert.match(doc.getElementById('mesh-selected').textContent, /Hall relay · under another root: only through the broker/)
    } finally { dom.window.close() }
})

test('RCM mesh cards dragged aside stay until the tree changes, then flow back into place', () => {
    const dom = meshPage()
    try {
        run(dom, `setCanvasView('mesh')`)
        send(dom, meshNodes())
        const before = positions(dom)[500]
        const zoom = run(dom, 'zoomLevel')
        const mouse = (type, x, buttons = 1, target = card(dom, '500')) =>
            target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, clientX: x, clientY: 50, button: 0, buttons }))
        mouse('mousedown', 100)
        mouse('mousemove', 300, 1, dom.window.document)
        mouse('mouseup', 300, 0, dom.window.document)
        const moved = positions(dom)[500]
        assert.ok(Math.abs(moved.x - (before.x + 200 / zoom)) < 0.01)
        assert.match(card(dom, '500').style.transform, new RegExp(`translate\\(${Math.round((moved.x - 108) * 10) / 10}px`))
        send(dom, meshNodes({ 500: report({ parent: 100, rssi: -40 }) }))
        assert.deepEqual(positions(dom)[500], moved, 'a report without a new parent keeps it')
        send(dom, meshNodes({ 500: report({ parent: 200 }) }))
        assert.ok(positions(dom)[500].y > positions(dom)[200].y, 'a new parent re-flows the tree')
        assertNoOverlaps(dom)
    } finally { dom.window.close() }
})

test('RCM mesh device list sorts by column with unknown values last and flies to a row', () => {
    const dom = meshPage()
    try {
        name(dom, { 100: 'A root', 200: 'B relay', 300: 'C gateway', 500: 'D switch' })
        run(dom, `setCanvasView('mesh'); MeshView.toggleDetails(true)`)
        send(dom, meshNodes({ 402: report({ parent: 300, layer: null, rssi: 0 }) }))
        const doc = dom.window.document
        const header = label => [...doc.querySelectorAll('#mesh-list th button')].find(button => button.textContent.startsWith(label))
        const signals = () => [...doc.querySelectorAll('#mesh-list tbody tr')].map(row => row.children[2].textContent)
        header('Signal').click()
        assert.deepEqual(signals(), ['-85', '-75', '-70', '-60', '-60', '-50', '-48', '–'])
        header('Signal').click()
        assert.deepEqual(signals(), ['-48', '-50', '-60', '-60', '-70', '-75', '-85', '–'])
        assert.equal(header('Signal').parentElement.getAttribute('aria-sort'), 'descending')
        const about = key => doc.querySelector(`#mesh-list tr[data-key="${key}"] .mesh-row-about`).textContent
        assert.equal(about('300'), 'Switch · Gateway')
        assert.equal(about('401'), 'Remote')
        assert.equal(about('200'), 'Relay 16')
        doc.querySelector('#mesh-list tr[data-key="300"]').click()
        assert.ok(card(dom, '300').classList.contains('mesh-selected'))
        assert.ok(doc.querySelector('#mesh-list tr[data-key="300"]').classList.contains('mesh-row-selected'))
    } finally { dom.window.close() }
})

test('RCM mesh details keep the keyboard on the same control when a report or a sort rebuilds them', () => {
    const dom = meshPage()
    try {
        name(dom, { 100: 'A root', 200: 'B relay', 300: 'C gateway', 500: 'D switch' })
        run(dom, `setCanvasView('mesh'); MeshView.toggleDetails(true)`)
        send(dom, meshNodes({ 600: report({ parent: 500, online: false }) }))
        run(dom, `switches[600] = { name: 'E old' }; MeshView.refresh()`)
        const doc = dom.window.document
        const row = doc.querySelector('#mesh-list tr[data-key="300"]')
        row.focus()
        // Weaker now: the list is rebuilt, and with the signal column sorted, the row moves.
        doc.querySelector('#mesh-list th button[data-key="sort-rssi"]').click()
        doc.querySelector('#mesh-list tr[data-key="300"]').focus()
        send(dom, meshNodes({ 300: report({ parent: 200, layer: 3, rssi: -95 }), 600: report({ parent: 500, online: false }) }))
        assert.notEqual(doc.activeElement, row)
        assert.equal(doc.activeElement.dataset.key, '300')
        assert.equal(doc.querySelector('#mesh-list tbody tr').dataset.key, '300', 'the row moved to the top')
        // A sort header pressed with the keyboard stays focused.
        const header = doc.querySelector('#mesh-list th button[data-key="sort-layer"]')
        header.focus()
        header.click()
        assert.equal(doc.activeElement.dataset.key, 'sort-layer')
        assert.match(doc.activeElement.textContent, /Layer ▲/)
        // So does a warning chip, though its text changes as time passes.
        const chip = doc.querySelector('.mesh-chip[data-key="offline:600"]')
        chip.focus()
        send(dom, meshNodes({ 600: report({ parent: 500, online: false, seen: NOW - 300 }) }))
        assert.equal(doc.activeElement.dataset.key, 'offline:600')
        assert.notEqual(doc.activeElement, chip)
        // Nothing focused in the panel: a report takes the focus nowhere.
        doc.activeElement.blur()
        send(dom, meshNodes())
        assert.equal(doc.activeElement, doc.body)
    } finally { dom.window.close() }
})

test('RCM mesh brings a card picked off screen into sight without changing the zoom', () => {
    const dom = meshPage()
    try {
        run(dom, `setCanvasView('mesh')`)
        send(dom, meshNodes())
        run(dom, `panX = -40000; panY = 30000; renderView()`)
        const zoom = run(dom, 'zoomLevel')
        run(dom, `MeshView.select('300')`)
        const camera = value(dom, '({ zoomLevel, panX, panY })')
        const at = positions(dom)[300]
        const { width, height } = value(dom, 'viewportSize()')
        assert.equal(camera.zoomLevel, zoom)
        assert.ok(Math.abs(at.x * zoom + camera.panX - width / 2) < 0.5)
        assert.ok(Math.abs(at.y * zoom + camera.panY - height / 2) < 0.5)
        // A card in sight stays put when selected.
        run(dom, `MeshView.select('200')`)
        assert.deepEqual(value(dom, '({ zoomLevel, panX, panY })'), camera)
        // From the panel, the view goes to it and closer.
        run(dom, `zoomLevel = 0.3; renderView(); MeshView.select('100', { fly: true })`)
        assert.equal(run(dom, 'zoomLevel'), 0.8)
    } finally { dom.window.close() }
})

test('RCM mesh waits for the configuration to load and reload instead of drawing devices without their names', () => {
    // /rcm#mesh: the first report can come before RCM has loaded its configuration.
    const dom = meshPage({ hash: '#mesh', configured: false })
    try {
        const names = { 100: 'Root relay', 200: 'Hall relay', 300: 'Gateway switch', 500: 'Porch switch', 600: 'Old switch' }
        const nodes = changes => meshNodes({ 600: report({ parent: 500, online: false }), ...changes })
        send(dom, nodes())
        assert.equal(dom.window.document.querySelectorAll('#mesh-canvas .mesh-node').length, 0)
        // Loaded: rcm.js refreshes the view, which is fitted to the named tree.
        run(dom, `State.configurationVersion = 1`)
        name(dom, names)
        run(dom, `MeshView.refresh()`)
        assert.equal(card(dom, '100').querySelector('.mesh-node-name').textContent, 'Root relay')
        assert.ok(card(dom, '600'))
        const before = positions(dom)
        // A new device: Turbacz sends an update and its first report together,
        // and loadConfiguration empties the lists until the server answers.
        run(dom, `isLoadingConnections = true; switches = {}; relays = {}`)
        send(dom, nodes({ 700: report({ parent: 300, layer: 4 }) }))
        assert.equal(card(dom, '100').querySelector('.mesh-node-name').textContent, 'Root relay')
        assert.ok(card(dom, '600'), 'an offline device stays')
        assert.equal(card(dom, '700'), null, 'the new device waits for its name')
        assert.deepEqual(positions(dom), before)
        // Loaded: rcm.js refreshes the view.
        name(dom, { ...names, 700: 'New switch' })
        run(dom, `isLoadingConnections = false; MeshView.refresh()`)
        assert.equal(card(dom, '700').querySelector('.mesh-node-name').textContent, 'New switch')
        assert.ok(card(dom, '600'))
        assert.ok(positions(dom)[700].y > positions(dom)[300].y)
    } finally { dom.window.close() }
})
