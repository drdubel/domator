// ============================================
// RCM MESH VIEW
// How the devices hang together: the ESP-MESH tree from the router down to
// every node and battery remote, drawn on the same pan/zoom canvas as the
// wiring (rcm.js). Turbacz sends every device's place with online_status
// (StateManager.mesh_snapshot); this view only reads it.
// ============================================
; (() => {
    const NODE_W = 216
    const NODE_H = 62
    const ROUTER_W = 164
    const ROUTER_H = 40
    const GAP_X = 28
    const LEVEL = NODE_H + 90 // tree rows, centre to centre
    const STACK_MIN = 3 // childless children stack below their parent from this many
    const STACK_INDENT = 44
    const STACK_GAP = 14
    const RING_GAP = NODE_W + 64 // radial layout: cards side by side on a ray keep room for the signal label
    const FLOW_MS = 450
    const FIT_MARGIN = 48
    const FIT_MAX_ZOOM = 1.1
    const MESH_LAYERS = 6 // mesh_agent.h
    const DEEP_LAYER = MESH_LAYERS - 1
    const WEAK_LINK_DBM = -80
    const RECENT_RESTART_S = 3600
    const LOW_HEAP_BYTES = 40000 // LOW_HEAP_THRESHOLD in domator_mesh.h
    const FREQUENT_MOVES = 3 // parent changes within the hour Turbacz counts
    const ROUTER = 'router'
    const TYPE_ORDER = { relay16: 0, relay8: 1, switch: 2, presence: 3, remote: 4 }
    const TYPE_LABELS = { relay8: 'Relay 8', relay16: 'Relay 16', switch: 'Switch', presence: 'mmWave', remote: 'Remote' }
    const ROOT_ORDER = { router: 0, ghost: 1, device: 2, group: 3 }
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

    const view = {
        nodes: {}, // device id -> its last report, as Turbacz keeps it
        serverNow: 0, // Turbacz's clock when it sent them
        receivedAt: 0, // ours, then
        layout: localStorage.getItem('rcm_mesh_layout') === 'radial' ? 'radial' : 'tree',
        detailsOpen: detailsOpenSetting(),
        active: false,
        pendingFit: false,
        selected: null, // node key
        graph: null,
        signature: '',
        target: new Map(), // key -> laid out centre
        drawn: new Map(), // key -> centre on screen, moving towards target
        flow: null,
        routes: [],
        sort: { key: 'name', dir: 1 },
        cards: new Map(), // key -> card element
        links: new Map(), // child key -> {group, line, hit, label}
        tooltip: null // child key of the link under the pointer
    }
    let canvas = null, svg = null, linkLayer = null, routeLayer = null, labelLayer = null

    function detailsOpenSetting() {
        const saved = localStorage.getItem('rcm_mesh_details')
        return saved ? saved === 'open' : window.innerWidth > 900
    }

    // ---------- small helpers ----------

    const $ = id => document.getElementById(id)
    const round = value => Math.round(value * 10) / 10

    // Strings become text nodes, so names can never become markup; nested
    // arrays are flattened and null, undefined and false are left out.
    function contents(children) {
        return children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false)
            .map(child => child instanceof Node ? child : String(child))
    }

    function h(tag, props = {}, ...children) {
        const el = document.createElement(tag)
        for (const [key, value] of Object.entries(props)) {
            if (value === null || value === undefined || value === false) continue
            if (key === 'class') el.className = value
            else if (key.startsWith('on')) el.addEventListener(key.slice(2), value)
            else el.setAttribute(key, value === true ? '' : value)
        }
        el.append(...contents(children))
        return el
    }

    function fill(el, ...children) {
        el.replaceChildren(...contents(children))
    }

    function svgElement(tag, attributes = {}) {
        const el = document.createElementNS(SVG_NS, tag)
        for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, value)
        return el
    }

    // Same steps as the signal bars on the wiring cards (getRssiIcon).
    function quality(rssi) {
        if (!Number.isFinite(rssi) || rssi === 0) return { name: 'unknown', label: 'Unknown' }
        if (rssi >= -55) return { name: 'excellent', label: 'Excellent' }
        if (rssi >= -67) return { name: 'good', label: 'Good' }
        if (rssi >= -78) return { name: 'fair', label: 'Fair' }
        return { name: 'poor', label: 'Poor' }
    }

    function knownRssi(rssi) {
        return quality(rssi).name === 'unknown' ? null : rssi
    }

    // Device IDs are the devices' softAP MAC addresses.
    function mac(id) {
        const hex = Number(id).toString(16).padStart(12, '0')
        return hex.length === 12 ? hex.match(/../g).join(':') : hex
    }

    function formatDuration(seconds) {
        seconds = Math.max(0, Math.round(seconds))
        if (seconds < 60) return `${seconds} s`
        const minutes = Math.floor(seconds / 60)
        if (minutes < 60) return `${minutes} min`
        const hours = Math.floor(minutes / 60)
        if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`
        const days = Math.floor(hours / 24)
        return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`
    }

    // Firmware reports its build time as a Unix timestamp of the build machine's clock.
    function formatFirmware(value) {
        if (!Number.isFinite(value) || value <= 0) return 'unknown'
        if (value > 1e9 && value < 1e10) return new Date(value * 1000).toISOString().slice(0, 16).replace('T', ' ')
        return String(value)
    }

    // Seconds since a moment on Turbacz's clock, counting on from when its last message came.
    function since(time) {
        const elapsed = Math.max(0, Date.now() / 1000 - view.receivedAt)
        return Math.max(0, view.serverNow - time + elapsed)
    }

    function age(record) {
        return since(record.seen)
    }

    function uptime(record) {
        if (!Number.isFinite(record.uptime)) return null
        return record.uptime + (record.online ? age(record) : 0)
    }

    function prefersReducedMotion() {
        return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    }

    function keyboardFocus(el) {
        try {
            return el.matches(':focus-visible')
        } catch {
            return true // a browser without :focus-visible
        }
    }

    // ---------- the graph ----------

    const knownDevice = key => key in switches || key in relays
    const isRelay = node => node.type === 'relay8' || node.type === 'relay16'

    function deviceName(node) {
        const relay = relays[node.key], sw = switches[node.key]
        const name = isRelay(node) ? relay?.name ?? sw?.name : sw?.name ?? relay?.name
        return name || `Device ${node.key}`
    }

    function nodeName(node) {
        if (node.kind === 'device') return deviceName(node)
        if (node.kind === 'ghost') return mac(node.id)
        if (node.kind === 'router') return 'Router'
        return node.label
    }

    function compareNodes(a, b) {
        const rank = node => node.kind === 'device' ? TYPE_ORDER[node.type] ?? 5 : node.kind === 'ghost' ? 6 : 7
        return rank(a) - rank(b) || collator.compare(nodeName(a), nodeName(b)) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    }

    function buildGraph() {
        const nodes = new Map()
        const add = (key, fields) => {
            const node = { key, kind: 'device', children: [], parent: null, parentKey: null, w: NODE_W, h: NODE_H, ...fields }
            nodes.set(key, node)
            return node
        }
        const router = add(ROUTER, { kind: 'router', w: ROUTER_W, h: ROUTER_H })
        for (const [key, record] of Object.entries(view.nodes)) {
            if (!record || typeof record !== 'object') continue
            // Offline and deleted from RCM: nothing to show any more.
            if (!record.online && !knownDevice(key)) continue
            add(key, { id: Number(key), record, type: State.deviceRoles[key]?.type || 'switch' })
        }
        const groups = {}
        const group = (name, label) => groups[name] ||= add(`group-${name}`, { kind: 'group', label, w: ROUTER_W + 40, h: ROUTER_H })
        for (const node of [...nodes.values()]) {
            if (node.kind !== 'device') continue
            const { record } = node
            const parent = record.parent === null || record.parent === undefined ? null : String(record.parent)
            if (record.root) {
                node.parentKey = ROUTER
            } else if (parent && parent !== node.key) {
                // A parent that does not report itself still holds its children.
                if (!nodes.has(parent)) add(parent, { kind: 'ghost', id: Number(parent) })
                node.parentKey = parent
            } else {
                node.parentKey = node.type === 'remote'
                    ? group('espnow', 'Via ESP-NOW · gateway unknown').key
                    : group('orphans', 'No parent reported').key
            }
        }
        breakCycles(nodes)
        for (const node of nodes.values()) {
            node.parent = node.parentKey ? nodes.get(node.parentKey) : null
            node.parent?.children.push(node)
        }
        for (const node of nodes.values()) node.children.sort(compareNodes)
        // The root Turbacz talks to comes first if the mesh has split.
        const primary = String(root_id)
        router.children.sort((a, b) => (b.key === primary) - (a.key === primary) || compareNodes(a, b))
        const roots = [...nodes.values()].filter(node => !node.parent)
            .sort((a, b) => ROOT_ORDER[a.kind] - ROOT_ORDER[b.kind] || compareNodes(a, b))
        return { nodes, roots, router }
    }

    // Reports from different moments can describe a loop; the oldest link in it goes.
    function breakCycles(nodes) {
        const state = new Map() // key -> 'walking' | 'done'
        for (const start of nodes.values()) {
            const path = []
            let node = start
            while (node && !state.has(node.key)) {
                state.set(node.key, 'walking')
                path.push(node)
                node = node.parentKey ? nodes.get(node.parentKey) : null
            }
            if (node && state.get(node.key) === 'walking') {
                const loop = path.slice(path.indexOf(node))
                loop.reduce((a, b) => (b.record?.seen ?? 0) < (a.record?.seen ?? 0) ? b : a).parentKey = null
            }
            path.forEach(visited => state.set(visited.key, 'done'))
        }
    }

    function signatureOf(graph) {
        const parts = [...graph.nodes.values()].map(node =>
            `${node.key}<${node.parent?.key ?? ''}:${node.kind}:${node.type ?? ''}:${nodeName(node)}`)
        return `${view.layout}|${root_id}|${parts.sort().join('|')}`
    }

    // ---------- layouts (card centres) ----------

    // Children in a row below their parent; childless children stack in a
    // column once there are a few, so that a gateway's remotes stay compact.
    function layoutTree(roots, positions = new Map(), top = 0) {
        const measure = node => {
            node.tree = true
            const kids = node.children
            node.stacked = kids.length >= STACK_MIN && kids.every(kid => !kid.children.length)
            if (!kids.length) {
                node.blockW = node.w
            } else if (node.stacked) {
                kids.forEach(kid => { kid.tree = true })
                node.blockW = Math.max(node.w, STACK_INDENT + Math.max(...kids.map(kid => kid.w)))
            } else {
                const row = kids.reduce((sum, kid) => sum + measure(kid), 0) + GAP_X * (kids.length - 1)
                node.blockW = Math.max(node.w, row)
            }
            return node.blockW
        }
        const place = (node, left, y) => {
            const kids = node.children
            if (!kids.length) {
                positions.set(node.key, { x: left + node.blockW / 2, y })
            } else if (node.stacked) {
                positions.set(node.key, { x: left + node.w / 2, y })
                kids.forEach((kid, i) => positions.set(kid.key, {
                    x: left + STACK_INDENT + kid.w / 2,
                    y: y + LEVEL + i * (NODE_H + STACK_GAP)
                }))
            } else {
                const row = kids.reduce((sum, kid) => sum + kid.blockW, 0) + GAP_X * (kids.length - 1)
                let cursor = left + (node.blockW - row) / 2
                for (const kid of kids) {
                    place(kid, cursor, y + LEVEL)
                    cursor += kid.blockW + GAP_X
                }
                positions.set(node.key, { x: (positions.get(kids[0].key).x + positions.get(kids.at(-1).key).x) / 2, y })
            }
        }
        let left = 0
        for (const root of roots) {
            measure(root)
            // Nodes without a known place line up with the mesh roots.
            place(root, left, top + (root.kind === 'router' ? 0 : LEVEL))
            left += root.blockW + GAP_X * 3
        }
        return positions
    }

    // The root in the middle and every layer on a ring around it; each subtree
    // gets a slice of the circle in proportion to its leaves.
    function layoutRadial(graph) {
        const positions = new Map()
        const { router } = graph
        const centre = router.children.length === 1 ? router.children[0] : router
        const leaves = new Map()
        const count = node => {
            const total = node.children.length ? node.children.reduce((sum, kid) => sum + count(kid), 0) : 1
            leaves.set(node.key, total)
            return total
        }
        count(centre)
        centre.radial = true
        positions.set(centre.key, { x: 0, y: 0 })
        // A lone root leaves room above it for the router.
        const gap = centre === router ? 0 : Math.PI / 3
        const rings = []
        const spread = (node, depth, from, wedge) => {
            (rings[depth] ||= []).push({ node, angle: from + wedge / 2, wedge })
            let cursor = from
            for (const kid of node.children) {
                const share = wedge * leaves.get(kid.key) / leaves.get(node.key)
                spread(kid, depth + 1, cursor, share)
                cursor += share
            }
        }
        let cursor = -Math.PI / 2 + gap / 2
        for (const kid of centre.children) {
            const share = (2 * Math.PI - gap) * leaves.get(kid.key) / leaves.get(centre.key)
            spread(kid, 1, cursor, share)
            cursor += share
        }
        let radius = 0
        for (let depth = 1; depth < rings.length; depth++) {
            // Wide enough that neighbours on the ring do not overlap.
            const narrowest = Math.min(...rings[depth].map(entry => entry.wedge))
            radius = Math.max(radius + RING_GAP, (NODE_W + GAP_X) / Math.max(narrowest, 1e-3))
            for (const { node, angle } of rings[depth]) {
                node.radial = true
                positions.set(node.key, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius })
            }
        }
        if (centre !== router) {
            router.radial = true
            positions.set(ROUTER, { x: 0, y: -RING_GAP * 0.75 })
        }
        // Anything not hanging from the router goes below, as small trees.
        const detached = graph.roots.filter(root => root !== router)
        if (detached.length) {
            const trees = layoutTree(detached)
            const xs = [...trees.values()].map(pos => pos.x)
            const shift = -(Math.min(...xs) + Math.max(...xs)) / 2
            const top = Math.min(...[...trees.values()].map(pos => pos.y))
            const below = radius + NODE_H + LEVEL
            for (const [key, pos] of trees) positions.set(key, { x: pos.x + shift, y: pos.y - top + below })
        }
        return positions
    }

    function bounds(positions) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
        for (const [key, pos] of positions) {
            const node = view.graph?.nodes.get(key)
            if (!node) continue
            minX = Math.min(minX, pos.x - node.w / 2)
            maxX = Math.max(maxX, pos.x + node.w / 2)
            minY = Math.min(minY, pos.y - node.h / 2)
            maxY = Math.max(maxY, pos.y + node.h / 2)
        }
        return Number.isFinite(minX) ? { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY } : null
    }

    // ---------- links ----------

    function linkKind(node) {
        if (node.parent.kind === 'group') return 'group'
        if (node.parent.kind === 'router') return 'uplink'
        return node.type === 'remote' ? 'espnow' : 'mesh'
    }

    // From the child to its parent, with where its label goes (none in stacks).
    function linkPath(node) {
        const parent = node.parent
        const c = view.drawn.get(node.key), p = view.drawn.get(parent.key)
        if (!c || !p) return null
        if (node.radial && parent.radial) {
            return { d: `M${round(c.x)},${round(c.y)}L${round(p.x)},${round(p.y)}`, x: (c.x + p.x) / 2, y: (c.y + p.y) / 2 }
        }
        if (parent.stacked) {
            const bus = p.x - parent.w / 2 + STACK_INDENT / 2
            const top = p.y + parent.h / 2
            const r = Math.max(0, Math.min(8, (c.y - top) / 2))
            return { d: `M${round(c.x - node.w / 2)},${round(c.y)}H${round(bus + r)}Q${round(bus)},${round(c.y)} ${round(bus)},${round(c.y - r)}V${round(top)}` }
        }
        const y1 = c.y - node.h / 2, y2 = p.y + parent.h / 2, mid = (y1 + y2) / 2
        return {
            d: `M${round(c.x)},${round(y1)}C${round(c.x)},${round(mid)} ${round(p.x)},${round(mid)} ${round(p.x)},${round(y2)}`,
            x: (c.x + p.x) / 2, y: mid
        }
    }

    // The signal label goes on a layer of its own, above the button routes.
    function createLink(key) {
        const group = svgElement('g', { 'data-child': key })
        const line = svgElement('path', { class: 'mesh-link-line' })
        const hit = svgElement('path', { class: 'mesh-link-hit' })
        const label = svgElement('text', { class: 'mesh-link-label', 'data-child': key })
        group.append(line, hit)
        labelLayer.append(label)
        return { group, line, hit, label }
    }

    function updateLink(node, link) {
        const kind = linkKind(node)
        const { record } = node
        const signal = kind === 'group' ? quality(null) : quality(record.rssi)
        const classes = ['mesh-link', `mesh-link-${kind}`, `q-${signal.name}`]
        if (!record.online) classes.push('mesh-link-offline')
        if (record.inferred) classes.push('mesh-link-inferred')
        link.group.setAttribute('class', classes.join(' '))
        link.label.textContent = kind !== 'group' && record.online && signal.name !== 'unknown' ? `${record.rssi} dBm` : ''
    }

    // In a stack, each child's line runs up the shared bus to the parent. Lines
    // are drawn from the bottom child up, so every stretch of the bus shows the
    // signal of the child just below it.
    function orderLinks(graph) {
        const ordered = []
        const visit = node => {
            const kids = node.stacked ? [...node.children].reverse() : node.children
            for (const kid of kids) {
                const link = view.links.get(kid.key)
                if (link) ordered.push(link.group)
                visit(kid)
            }
        }
        graph.roots.forEach(visit)
        linkLayer.append(...ordered)
    }

    // ---------- cards ----------

    function createCard(node) {
        const el = h('div', { 'data-key': node.key, tabindex: '0', role: 'button' })
        el._kind = node.kind
        const name = h('span', { class: 'mesh-node-name' })
        if (node.kind === 'device') {
            const parts = {
                name,
                dot: h('span', { class: 'status-indicator' }),
                type: h('span', { class: 'mesh-badge mesh-badge-type' }),
                gateway: h('span', { class: 'mesh-badge mesh-badge-gateway', title: 'ESP-NOW gateway for battery remotes' }, 'Gateway'),
                layer: h('span', { class: 'mesh-node-layer', title: 'Mesh layer' }),
                signal: h('span', { class: 'mesh-node-signal' }),
                ping: h('span', { class: 'mesh-node-ping', title: 'Ping from Turbacz' }),
                seen: h('span', { class: 'mesh-node-seen' })
            }
            // The gateway badge goes up with the name: the line below is full.
            el.append(h('div', { class: 'mesh-node-title' }, parts.dot, name, parts.gateway),
                h('div', { class: 'mesh-node-meta' }, parts.type, parts.layer, parts.signal, parts.ping, parts.seen))
            el._parts = parts
        } else if (node.kind === 'ghost') {
            const address = h('span', { class: 'mesh-node-mac' })
            el.append(h('div', { class: 'mesh-node-title' }, h('span', { class: 'status-indicator status-unknown' }), name),
                h('div', { class: 'mesh-node-meta' }, address))
            el._parts = { name, address }
        } else {
            el.append(name)
            el._parts = { name }
        }
        return el
    }

    function routerLabel(graph) {
        const channels = [...new Set(graph.router.children
            .filter(root => root.record?.online).map(root => root.record.channel).filter(Number.isFinite))]
        return channels.length ? `⌂ Router · ch ${channels.join(' / ')}` : '⌂ Router'
    }

    function deviceStatus(node) {
        const { record } = node
        if (!record.online) return { name: 'offline', label: `Offline, last seen ${formatDuration(age(record))} ago` }
        if (up_to_date_devices[node.key] === false) return { name: 'outdated', label: 'Online, older firmware' }
        return { name: 'online', label: 'Online' }
    }

    function updateCard(node, el, graph) {
        const parts = el._parts
        const classes = ['mesh-node', `mesh-${node.kind}`]
        if (node.kind === 'device') {
            const { record } = node
            const status = deviceStatus(node)
            const signal = quality(record.rssi)
            const ping = devices_ping_times[node.key]
            classes.push(`mesh-type-${node.type}`)
            if (!record.online) classes.push('mesh-offline')
            if (record.root && record.online) classes.push('mesh-root')
            parts.dot.className = `status-indicator status-${status.name}`
            parts.dot.title = status.label
            parts.name.textContent = nodeName(node)
            parts.name.title = nodeName(node) // in full, should it not fit
            parts.type.textContent = TYPE_LABELS[node.type] || node.type
            parts.gateway.hidden = !State.deviceRoles[node.key]?.gateway
            parts.layer.textContent = Number.isFinite(record.layer) ? `L${record.layer}` : ''
            parts.layer.hidden = !record.online || !Number.isFinite(record.layer)
            parts.signal.textContent = `${record.rssi} dBm`
            parts.signal.className = `mesh-node-signal q-${signal.name}`
            parts.signal.title = record.root ? `Router signal: ${signal.label}` : `Signal from its parent: ${signal.label}`
            parts.signal.hidden = !record.online || signal.name === 'unknown'
            parts.ping.textContent = Number.isFinite(ping) ? `${Math.round(ping)} ms` : ''
            parts.ping.hidden = !record.online || !Number.isFinite(ping)
            parts.seen.textContent = `seen ${formatDuration(age(record))} ago`
            parts.seen.hidden = record.online
            el.setAttribute('aria-label', `${nodeName(node)}, ${TYPE_LABELS[node.type] || node.type}, ${status.label}`)
        } else if (node.kind === 'ghost') {
            parts.name.textContent = 'Not reporting'
            parts.address.textContent = mac(node.id)
            el.setAttribute('aria-label', `Device ${mac(node.id)}, which does not report`)
        } else {
            parts.name.textContent = node.kind === 'router' ? routerLabel(graph) : node.label
            el.setAttribute('aria-label', parts.name.textContent)
        }
        el.className = classes.join(' ')
    }

    // ---------- drawing ----------

    function ensureDom() {
        if (svg) return true
        canvas = $('mesh-canvas')
        if (!canvas) return false
        svg = svgElement('svg', { class: 'mesh-links', 'aria-hidden': 'true' })
        linkLayer = svgElement('g', { class: 'mesh-link-layer' })
        routeLayer = svgElement('g', { class: 'mesh-route-layer' })
        labelLayer = svgElement('g', { class: 'mesh-label-layer' })
        svg.append(linkLayer, routeLayer, labelLayer)
        canvas.append(svg)
        bindEvents()
        return true
    }

    function syncElements(graph) {
        for (const [key, el] of view.cards) {
            if (graph.nodes.get(key)?.kind === el._kind) continue
            el.remove()
            view.cards.delete(key)
        }
        for (const node of graph.nodes.values()) {
            let el = view.cards.get(node.key)
            if (!el) {
                el = createCard(node)
                view.cards.set(node.key, el)
                canvas.append(el)
            }
            updateCard(node, el, graph)
        }
        for (const [key, link] of view.links) {
            if (graph.nodes.get(key)?.parent) continue
            link.group.remove()
            link.label.remove()
            view.links.delete(key)
        }
        for (const node of graph.nodes.values()) {
            if (!node.parent) continue
            let link = view.links.get(node.key)
            if (!link) {
                link = createLink(node.key)
                view.links.set(node.key, link)
                linkLayer.append(link.group)
            }
            updateLink(node, link)
        }
    }

    function paint() {
        const graph = view.graph
        if (!graph) return
        for (const [key, el] of view.cards) {
            const node = graph.nodes.get(key), pos = view.drawn.get(key)
            if (!node || !pos) continue
            el.style.transform = `translate(${round(pos.x - node.w / 2)}px, ${round(pos.y - node.h / 2)}px)`
        }
        for (const [key, link] of view.links) {
            const node = graph.nodes.get(key)
            const path = node?.parent ? linkPath(node) : null
            if (!path) continue
            link.line.setAttribute('d', path.d)
            link.hit.setAttribute('d', path.d)
            link.label.style.display = path.x === undefined ? 'none' : ''
            if (path.x !== undefined) {
                link.label.setAttribute('x', round(path.x))
                link.label.setAttribute('y', round(path.y))
            }
        }
        for (const path of routeLayer.children) {
            const node = graph.nodes.get(path.dataset.key)
            const geometry = node?.parent ? linkPath(node) : null
            if (geometry) path.setAttribute('d', geometry.d)
        }
        // The SVG covers the cards so that every line can be hovered.
        const box = bounds(view.drawn)
        if (box) {
            const margin = 60
            const x = round(box.minX - margin), y = round(box.minY - margin)
            const width = round(box.width + 2 * margin), height = round(box.height + 2 * margin)
            svg.setAttribute('viewBox', `${x} ${y} ${width} ${height}`)
            Object.assign(svg.style, { left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px` })
        }
    }

    // Move every card from where it is drawn to its new place.
    function flowTo(target, animate) {
        const from = new Map()
        for (const [key, pos] of target) {
            // New cards grow out of their parent.
            const parent = view.graph.nodes.get(key)?.parent
            from.set(key, view.drawn.get(key) || (parent && (view.drawn.get(parent.key) || target.get(parent.key))) || pos)
        }
        view.target = target
        if (view.flow) cancelFrame(view.flow.frame)
        view.flow = null
        if (!animate || prefersReducedMotion()) {
            view.drawn = new Map(target)
            paint()
            return
        }
        const flow = view.flow = { start: null, frame: null }
        const step = time => {
            if (view.flow !== flow) return
            if (flow.start === null && time !== undefined) flow.start = time
            const t = time === undefined ? 1 : Math.min(1, (time - flow.start) / FLOW_MS)
            const eased = 1 - Math.pow(1 - t, 3)
            view.drawn = new Map([...target].map(([key, to]) => {
                const start = from.get(key)
                return [key, { x: start.x + (to.x - start.x) * eased, y: start.y + (to.y - start.y) * eased }]
            }))
            paint()
            if (t < 1) flow.frame = nextFrame(step)
            else view.flow = null
        }
        flow.frame = nextFrame(step)
    }

    function finishFlow() {
        if (!view.flow) return
        cancelFrame(view.flow.frame)
        view.flow = null
        view.drawn = new Map(view.target)
        paint()
    }

    // rcm.js's device lists give the names and tell which offline devices are
    // still in RCM. They are empty until its configuration first loads, and
    // again while it reloads it, which a new device causes together with its
    // first report. Drawn then, every card would read "Device …" and re-sort a
    // moment later. rcm.js refreshes this view after every load.
    function configurationReady() {
        return State.configurationVersion > 0 && !isLoadingConnections
    }

    function render() {
        if (!view.active || !ensureDom() || !configurationReady()) return
        const graph = view.graph = buildGraph()
        syncElements(graph)
        // Layout is cheap and marks how each line is drawn; cards only move
        // when the tree changes, so a card dragged aside stays until then.
        const target = view.layout === 'radial' ? layoutRadial(graph) : layoutTree(graph.roots)
        const signature = signatureOf(graph)
        if (signature !== view.signature) {
            view.signature = signature
            orderLinks(graph)
            flowTo(target, view.drawn.size > 0)
        } else {
            paint()
        }
        applySelection()
        renderDetails()
        updateToolbar()
        if (view.pendingFit && graph.nodes.size > 1) {
            view.pendingFit = false
            fit({ animate: false })
        }
    }

    // ---------- selection and button routes ----------

    // A press goes up to the root, which routes it down to each relay.
    function routeBetween(fromKey, toKey) {
        const route = { from: fromKey, to: toKey, hops: [], reachable: false, root: null }
        const from = view.graph.nodes.get(fromKey), to = view.graph.nodes.get(toKey)
        if (!from || !to) return route
        const climb = node => {
            const path = []
            for (let step = node; step && step.kind !== 'router'; step = step.parent) path.push(step)
            return path
        }
        const up = climb(from), down = climb(to)
        const top = up.at(-1)
        const underRouter = node => node?.parent?.kind === 'router'
        // A split mesh: each part has its own root and only the broker joins them.
        route.split = underRouter(top) && underRouter(down.at(-1)) && top !== down.at(-1)
        if (!top || top !== down.at(-1) || !underRouter(top)) return route
        route.reachable = true
        route.root = top.key
        route.hops = [
            ...up.slice(0, -1).map(node => ({ key: node.key, dir: 'up' })),
            ...down.slice(0, -1).map(node => ({ key: node.key, dir: 'down' }))
        ]
        return route
    }

    // Routes from a switch to the relays its buttons drive, or to a relay from
    // the switches that drive it. A relay's own buttons share its ID and stay out.
    function routesOf(node) {
        if (node?.kind !== 'device') return []
        const targets = switchKey => Object.values(connections[switchKey] || {}).flat()
        const pairs = new Map()
        const pair = (from, to) => { if (from !== to) pairs.set(`${from}>${to}`, [from, to]) }
        for (const target of targets(node.key)) pair(node.key, String(target.relayId))
        for (const switchKey of Object.keys(connections)) {
            if (targets(switchKey).some(target => String(target.relayId) === node.key)) pair(switchKey, node.key)
        }
        return [...pairs.values()].map(([from, to]) => routeBetween(from, to))
    }

    function applySelection() {
        const graph = view.graph
        if (!graph || !canvas) return
        const selected = view.selected ? graph.nodes.get(view.selected) : null
        if (!selected) view.selected = null
        const lit = new Set()
        view.routes = selected ? routesOf(selected) : []
        if (selected) {
            for (let node = selected; node; node = node.parent) lit.add(node.key)
            const below = [...selected.children]
            while (below.length) {
                const node = below.pop()
                lit.add(node.key)
                below.push(...node.children)
            }
            for (const route of view.routes) {
                lit.add(route.from)
                lit.add(route.to)
                for (const hop of route.hops) {
                    lit.add(hop.key)
                    lit.add(graph.nodes.get(hop.key).parent.key)
                }
            }
        }
        const ends = new Set(view.routes.flatMap(route => [route.from, route.to]))
        canvas.classList.toggle('mesh-has-selection', Boolean(selected))
        for (const [key, el] of view.cards) {
            el.classList.toggle('mesh-lit', lit.has(key))
            el.classList.toggle('mesh-selected', key === view.selected)
            el.classList.toggle('mesh-route-end', ends.has(key) && key !== view.selected)
            el.setAttribute('aria-pressed', String(key === view.selected))
        }
        for (const [key, link] of view.links) {
            const node = graph.nodes.get(key)
            const on = lit.has(key) && lit.has(node.parent.key)
            link.group.classList.toggle('mesh-lit', on)
            link.label.classList.toggle('mesh-lit', on)
        }
        const hops = new Map()
        for (const route of view.routes) for (const hop of route.hops) hops.set(`${hop.key}:${hop.dir}`, hop)
        routeLayer.replaceChildren(...[...hops.values()].map(hop => {
            const path = svgElement('path', { class: `mesh-route mesh-route-${hop.dir}` })
            path.dataset.key = hop.key
            return path
        }))
        paint()
    }

    // fly: chosen in the panel, so go there. Picked on the canvas, the card
    // only moves out from under the panel that opens.
    function select(key, { fly = false } = {}) {
        if (!view.graph?.nodes.has(key)) return
        view.selected = key
        if (!view.detailsOpen) setDetailsOpen(true)
        applySelection()
        renderDetails()
        if (fly) flyTo(key)
        else if (!inSight(key)) flyTo(key, { closer: false })
    }

    function clear() {
        if (!view.selected) return
        view.selected = null
        applySelection()
        renderDetails()
    }

    // ---------- the camera (rcm.js pan/zoom) ----------

    // Room the details panel takes: on the right, or at the bottom on phones.
    function detailsInset() {
        const panel = $('mesh-details'), wrapper = $('canvas-wrapper')
        if (!view.detailsOpen || !panel || panel.hidden || !wrapper) return { right: 0, bottom: 0 }
        const p = panel.getBoundingClientRect(), w = wrapper.getBoundingClientRect()
        if (!p.width || !w.width) return { right: 0, bottom: 0 }
        return p.left > w.left + w.width / 2
            ? { right: Math.max(0, w.right - p.left), bottom: 0 }
            : { right: 0, bottom: Math.max(0, w.bottom - p.top) }
    }

    function fit({ animate = true } = {}) {
        const box = view.graph && bounds(view.target)
        if (!box) {
            view.pendingFit = true
            return
        }
        const { width, height } = viewportSize()
        const inset = detailsInset()
        const room = { width: Math.max(160, width - inset.right - 2 * FIT_MARGIN), height: Math.max(160, height - inset.bottom - 2 * FIT_MARGIN) }
        const zoom = clampZoom(Math.min(FIT_MAX_ZOOM, room.width / box.width, room.height / box.height))
        const x = (width - inset.right) / 2 - (box.minX + box.maxX) / 2 * zoom
        const y = (height - inset.bottom) / 2 - (box.minY + box.maxY) / 2 * zoom
        if (animate) {
            animateViewTo(zoom, x, y)
            return
        }
        stopViewAnimation()
        zoomLevel = zoom
        panX = x
        panY = y
        renderView()
        saveCanvasView()
    }

    // Centre a card in the room beside the details panel; closer zooms in
    // to readable size too.
    function flyTo(key, { closer = true } = {}) {
        const pos = view.drawn.get(key) || view.target.get(key)
        if (!pos) return
        const { width, height } = viewportSize()
        const inset = detailsInset()
        const zoom = closer ? Math.max(zoomLevel, 0.8) : zoomLevel
        animateViewTo(zoom, (width - inset.right) / 2 - pos.x * zoom, (height - inset.bottom) / 2 - pos.y * zoom)
    }

    // Whether a card's centre is on screen and not under the details panel.
    function inSight(key) {
        const pos = view.drawn.get(key) || view.target.get(key)
        if (!pos) return true
        const { width, height } = viewportSize()
        const inset = detailsInset()
        const x = pos.x * zoomLevel + panX, y = pos.y * zoomLevel + panY
        return x >= 0 && x <= width - inset.right && y >= 0 && y <= height - inset.bottom
    }

    // ---------- details panel ----------

    function nodeButton(node, text = nodeName(node)) {
        return h('button', { type: 'button', class: 'mesh-node-link', onclick: () => select(node.key, { fly: true }) }, text)
    }

    function facts(rows) {
        return h('dl', { class: 'mesh-facts' }, rows.filter(Boolean).map(([term, value]) => [h('dt', {}, term), h('dd', {}, value)]))
    }

    function devicesOf(graph) {
        return [...graph.nodes.values()].filter(node => node.kind === 'device')
    }

    function primaryRoot(graph) {
        const roots = graph.router.children.filter(node => node.record?.online)
        return roots.find(node => node.key === String(root_id)) || roots[0] || null
    }

    function renderSummary(graph) {
        const section = $('mesh-summary')
        const devices = devicesOf(graph)
        if (!devices.length) {
            fill(section, h('h3', {}, 'Summary'),
                h('p', { class: 'mesh-empty' }, 'No reports yet. Every device reports every 15 seconds, battery remotes every minute.'))
            return
        }
        const online = devices.filter(node => node.record.online)
        const meshNodes = online.filter(node => node.type !== 'remote')
        const root = primaryRoot(graph)
        const peers = root?.record.peers
        const depth = Math.max(0, ...meshNodes.map(node => node.record.layer).filter(Number.isFinite))
        const weakest = online.filter(node => node.parent && linkKind(node) !== 'group' && linkKind(node) !== 'uplink' && knownRssi(node.record.rssi) !== null)
            .sort((a, b) => a.record.rssi - b.record.rssi)[0]
        const gateways = devices.filter(node => State.deviceRoles[node.key]?.gateway)
        const remotes = devices.filter(node => node.type === 'remote')
        fill(section, h('h3', {}, 'Summary'), facts([
            ['Root', root ? [nodeButton(root), ` · channel ${root.record.channel ?? '?'}`] : 'none online'],
            root && ['Router signal', `${root.record.rssi} dBm · ${quality(root.record.rssi).label}`],
            ['Mesh nodes', Number.isFinite(peers) && peers >= 0
                ? `${meshNodes.length} of ${peers + 1} reporting` : `${meshNodes.length} reporting`],
            depth && ['Depth', `${depth} of ${MESH_LAYERS} layers`],
            weakest && ['Weakest link', [nodeButton(weakest), ' → ', nodeButton(weakest.parent), ' · ',
                h('span', { class: 'mesh-nowrap' }, `${weakest.record.rssi} dBm`)]],
            ['Gateways', gateways.length ? gateways.map((node, i) => [i ? ', ' : '', nodeButton(node)]) : 'none'],
            remotes.length && ['Remotes', `${remotes.filter(node => node.record.online).length} of ${remotes.length} online`]
        ]))
    }

    function collectWarnings(graph) {
        const devices = devicesOf(graph)
        const online = devices.filter(node => node.record.online)
        const meshNodes = online.filter(node => node.type !== 'remote')
        const root = primaryRoot(graph)
        const warnings = []
        // The id keeps a warning's chips apart from another's, also across re-renders.
        const add = (id, level, title, items, note) => {
            if (items.length || note) warnings.push({ id, level, title, items, note })
        }
        const roots = online.filter(node => node.record.root)
        if (roots.length > 1) {
            add('split', 'error', `The mesh has split: ${roots.length} roots`,
                roots.map(node => ({ node, detail: `channel ${node.record.channel ?? '?'}` })),
                'Each part has its own root; a button reaches relays in another part only through the broker.')
        }
        const channel = root?.record.channel
        const elsewhere = meshNodes.filter(node => Number.isFinite(node.record.channel) && Number.isFinite(channel) && node.record.channel !== channel)
        if (elsewhere.length) {
            add('channel', 'error', `Nodes on another channel than the root (${channel})`,
                elsewhere.map(node => ({ node, detail: `channel ${node.record.channel}` })))
        }
        add('weak', 'warn', `Weak links (below ${WEAK_LINK_DBM} dBm)`, online
            .filter(node => node.parent && linkKind(node) !== 'group' && knownRssi(node.record.rssi) !== null && node.record.rssi < WEAK_LINK_DBM)
            .map(node => ({ node, detail: `${node.record.rssi} dBm to ${linkKind(node) === 'uplink' ? 'the router' : nodeName(node.parent)}` })))
        const ghosts = [...graph.nodes.values()].filter(node => node.kind === 'ghost')
        add('ghost', 'warn', 'Parents that send no reports', ghosts.map(node => ({ node, detail: `parent of ${node.children.length}` })))
        if (Number.isFinite(root?.record.peers) && root.record.peers + 1 > meshNodes.length) {
            const missing = root.record.peers + 1 - meshNodes.length
            add('missing', 'warn', `${missing} mesh node${missing === 1 ? '' : 's'} not reporting`, [],
                'The root counts more nodes than report: older firmware, or devices that have not reported since Turbacz started.')
        }
        add('offline', 'warn', 'Offline', devices.filter(node => !node.record.online)
            .map(node => ({ node, detail: `seen ${formatDuration(age(node.record))} ago` })))
        add('deep', 'warn', `Deep in the mesh (layer ${DEEP_LAYER} of ${MESH_LAYERS} or below)`, meshNodes
            .filter(node => node.record.layer >= DEEP_LAYER)
            .map(node => ({ node, detail: `layer ${node.record.layer}` })),
            meshNodes.some(node => node.record.layer >= MESH_LAYERS) ? 'Nodes on the last layer cannot take children.' : null)
        add('moves', 'warn', 'Changing parent often', devices.filter(node => node.record.parent_changes >= FREQUENT_MOVES)
            .map(node => ({ node, detail: `${node.record.parent_changes} times in the last hour` })))
        add('heap', 'warn', 'Low free memory', online.filter(node => Number.isFinite(node.record.heap) && node.record.heap < LOW_HEAP_BYTES)
            .map(node => ({ node, detail: `${Math.round(node.record.heap / 1024)} kB free` })))
        const restarted = online.filter(node => uptime(node.record) !== null && uptime(node.record) < RECENT_RESTART_S)
        add('restart', 'info', 'Restarted in the last hour', restarted
            .map(node => ({ node, detail: `${formatDuration(uptime(node.record))} ago` })))
        add('firmware', 'info', 'Older firmware', online.filter(node => up_to_date_devices[node.key] === false)
            .map(node => ({ node, detail: formatFirmware(node.record.firmware) })))
        return warnings
    }

    function renderWarnings(graph) {
        const warnings = collectWarnings(graph)
        const section = $('mesh-warnings')
        if (!warnings.length) {
            fill(section, h('h3', {}, 'Warnings'), h('p', { class: 'mesh-ok' }, '✓ Nothing to report'))
            return
        }
        fill(section, h('h3', {}, `Warnings (${warnings.length})`), h('ul', { class: 'mesh-warnings' },
            warnings.map(warning => h('li', { class: `mesh-warning mesh-warning-${warning.level}` },
                h('div', { class: 'mesh-warning-title' }, warning.title),
                warning.note && h('p', { class: 'mesh-warning-note' }, warning.note),
                warning.items.length > 0 && h('div', { class: 'mesh-chips' }, warning.items.map(({ node, detail }) =>
                    h('button', {
                        type: 'button', class: 'mesh-chip', 'data-key': `${warning.id}:${node.key}`,
                        onclick: () => select(node.key, { fly: true })
                    },
                        h('span', { class: 'mesh-chip-name' }, nodeName(node)),
                        h('span', { class: 'mesh-chip-detail' }, detail))))))))
    }

    function routeList(title, routes, other) {
        if (!routes.length) return null
        return [h('h4', {}, title), h('ul', { class: 'mesh-routes' }, routes.map(route => {
            const node = view.graph.nodes.get(other(route))
            const hops = route.hops.length
            // Through the root, unless the root is one of the two ends.
            const via = !route.reachable || route.root === route.from || route.root === route.to ? ''
                : ` via ${nodeName(view.graph.nodes.get(route.root))}`
            return h('li', {},
                node ? nodeButton(node) : `Device ${other(route)}`,
                route.reachable ? ` · ${hops} hop${hops === 1 ? '' : 's'}${via}`
                    : route.split ? ' · under another root: only through the broker'
                        : ' · where it is in the mesh is unknown')
        }))]
    }

    function renderSelected(graph) {
        const section = $('mesh-selected')
        const node = view.selected ? graph.nodes.get(view.selected) : null
        section.hidden = !node
        if (!node) {
            fill(section)
            return
        }
        const close = h('button', { type: 'button', class: 'mesh-details-close', 'aria-label': 'Clear the selection', title: 'Clear the selection', onclick: clear }, '×')
        const children = node.children.length ? node.children.map((kid, i) => [i ? ', ' : '', nodeButton(kid)]) : 'none'
        if (node.kind !== 'device') {
            const about = {
                router: 'The Wi-Fi router the root connects to. Only the root reports its signal.',
                ghost: 'Other devices report this one as their parent, but it sends no status itself: a device that is not added to RCM, firmware without reports, or one that has not reported since Turbacz started.',
                group: node.key === 'group-espnow'
                    ? 'Battery remotes heard through a gateway. With several gateways enabled, Turbacz cannot tell which one unless the root names it in their report.'
                    : 'Devices that reported no parent.'
            }[node.kind]
            fill(section, h('div', { class: 'mesh-selected-head' }, h('h3', {}, nodeName(node)), close),
                h('p', { class: 'mesh-about' }, about),
                facts([
                    node.kind === 'ghost' && ['MAC', mac(node.id)],
                    node.kind === 'router' && ['Channel', routerLabel(graph).split('ch ')[1] || 'unknown'],
                    [node.kind === 'router' ? 'Roots' : 'Children', children]
                ]))
            return
        }
        const { record } = node
        const status = deviceStatus(node)
        const signal = quality(record.rssi)
        const role = State.deviceRoles[node.key] || {}
        const ping = devices_ping_times[node.key]
        const previous = record.previous_parent !== null && record.previous_parent !== undefined
            ? graph.nodes.get(String(record.previous_parent)) : null
        const parent = node.parent
        const parentText = !parent ? 'unknown'
            : parent.kind === 'router' ? 'the router (root)'
                : parent.kind === 'group' ? parent.label
                    : [nodeButton(parent), record.inferred ? ' (assumed: the only enabled gateway)' : '', node.type === 'remote' ? ' over ESP-NOW' : '']
        const routes = view.routes
        const actions = h('div', { class: 'mesh-actions' },
            h('button', { type: 'button', class: 'modal-btn', onclick: () => showDeviceInConnections(node.id, node.type) }, 'Show in Connections'),
            h('button', {
                type: 'button', class: 'modal-btn', title: 'Ask the device to install the latest uploaded firmware',
                onclick: () => {
                    if (confirm(`Update the firmware of ${nodeName(node)}?`)) updateDevice(node.id, isRelay(node) ? 'relay' : 'switch')
                }
            }, 'Update firmware'))
        fill(section,
            h('div', { class: 'mesh-selected-head' },
                h('h3', {}, nodeName(node)),
                h('span', { class: 'mesh-badge mesh-badge-type' }, TYPE_LABELS[node.type] || node.type),
                close),
            facts([
                ['Status', h('span', { class: `mesh-status mesh-status-${status.name}` }, status.label)],
                ['ID', String(node.id)],
                ['MAC', mac(node.id)],
                role.gateway && ['Gateway', `ESP-NOW gateway, STA ${role.gateway_mac || '?'}`],
                ['Firmware', `${formatFirmware(record.firmware)}${status.name === 'outdated' ? ' (older)' : ''}`],
                ['Parent', parentText],
                node.children.length && ['Children', children],
                Number.isFinite(record.layer) && ['Layer', `${record.layer} of ${MESH_LAYERS}`],
                ['Signal', knownRssi(record.rssi) === null ? 'unknown'
                    : `${record.rssi} dBm · ${signal.label}${record.root ? ' (router)' : ''}`],
                Number.isFinite(ping) && ['Ping', `${Math.round(ping)} ms`],
                Number.isFinite(record.channel) && ['Channel', String(record.channel)],
                record.online && uptime(record) !== null && ['Uptime', formatDuration(uptime(record))],
                Number.isFinite(record.heap) && ['Free memory', `${Math.round(record.heap / 1024)} kB`
                    + (record.low_heap ? ` · low ${record.low_heap} time${record.low_heap === 1 ? '' : 's'}` : '')],
                Number.isFinite(record.disconnects) && ['Disconnects', `${record.disconnects} since it started`],
                ['Parent changes', `${record.parent_changes || 0} in the last hour`],
                Number.isFinite(record.moved) && ['Last moved', [`${formatDuration(since(record.moved))} ago`,
                    previous ? [', from ', nodeButton(previous)] : '']],
                Number.isFinite(record.clicks) && ['Presses', `${record.clicks} since it started`],
                ['Last report', `${formatDuration(age(record))} ago`]
            ]),
            routeList('Its buttons reach', routes.filter(route => route.from === node.key), route => route.to),
            routeList('Driven by', routes.filter(route => route.to === node.key), route => route.from),
            actions)
    }

    // Type and status go under the name: six columns do not fit the panel.
    const COLUMNS = [
        { key: 'name', label: 'Device', value: node => nodeName(node) },
        { key: 'layer', label: 'Layer', value: node => Number.isFinite(node.record.layer) ? node.record.layer : null },
        { key: 'rssi', label: 'Signal', value: node => knownRssi(node.record.rssi) },
        { key: 'ping', label: 'Ping', value: node => Number.isFinite(devices_ping_times[node.key]) ? devices_ping_times[node.key] : null }
    ]

    function renderList(graph) {
        const section = $('mesh-list')
        const devices = devicesOf(graph)
        if (!devices.length) {
            fill(section)
            return
        }
        const column = COLUMNS.find(entry => entry.key === view.sort.key) || COLUMNS[0]
        const sorted = devices.sort((a, b) => {
            const x = column.value(a), y = column.value(b)
            if ((x === null) !== (y === null)) return x === null ? 1 : -1 // unknown last either way
            const order = x === null ? 0 : typeof x === 'number' ? x - y : collator.compare(x, y)
            return order * view.sort.dir || collator.compare(nodeName(a), nodeName(b))
        })
        const head = h('tr', {}, COLUMNS.map(entry => h('th', {
            scope: 'col', 'aria-sort': entry.key === view.sort.key ? (view.sort.dir > 0 ? 'ascending' : 'descending') : 'none'
        }, h('button', {
            type: 'button', 'data-key': `sort-${entry.key}`, onclick: () => {
                view.sort = { key: entry.key, dir: view.sort.key === entry.key ? -view.sort.dir : 1 }
                keepFocus(section, () => renderList(view.graph))
            }
        }, entry.label, entry.key === view.sort.key ? (view.sort.dir > 0 ? ' ▲' : ' ▼') : ''))))
        const rows = sorted.map(node => {
            const { record } = node
            const status = deviceStatus(node)
            const ping = devices_ping_times[node.key]
            const open = () => select(node.key, { fly: true })
            const about = [
                TYPE_LABELS[node.type] || node.type,
                State.deviceRoles[node.key]?.gateway && 'Gateway',
                status.name === 'offline' ? `seen ${formatDuration(age(record))} ago` : status.name === 'outdated' ? 'older firmware' : null
            ].filter(Boolean).join(' · ')
            return h('tr', {
                class: `mesh-row${node.key === view.selected ? ' mesh-row-selected' : ''}`, tabindex: '0', 'data-key': node.key,
                onclick: open, onkeydown: e => { if (e.key === 'Enter') open() }
            },
                h('td', {},
                    h('div', { class: 'mesh-row-name' },
                        h('span', { class: `status-indicator status-${status.name}`, title: status.label }), h('span', {}, nodeName(node))),
                    h('div', { class: 'mesh-row-about' }, about)),
                h('td', {}, Number.isFinite(record.layer) ? String(record.layer) : '–'),
                h('td', { class: `q-${quality(record.rssi).name}` }, knownRssi(record.rssi) === null ? '–' : `${record.rssi}`),
                h('td', {}, Number.isFinite(ping) ? `${Math.round(ping)}` : '–'))
        })
        fill(section, h('h3', {}, `Devices (${devices.length})`),
            h('table', { class: 'mesh-table' }, h('thead', {}, head), h('tbody', {}, rows)))
    }

    // What a focused control in the panel is: its key, or else its text.
    function focusKey(el) {
        return `${el.tagName}|${el.dataset.key ?? el.textContent}`
    }

    // The panel is rebuilt with every report (every 15 s), so the keyboard is
    // put back on the control it was on, or on the next one like it.
    function keepFocus(container, render) {
        const active = document.activeElement
        if (!active || active === document.body || !container.contains(active)) return render()
        const key = focusKey(active)
        const alike = () => [...container.querySelectorAll(active.tagName)].filter(el => focusKey(el) === key)
        const nth = alike().indexOf(active)
        render()
        if (active.isConnected) return
        const same = alike()
        same[Math.min(Math.max(nth, 0), same.length - 1)]?.focus({ preventScroll: true })
    }

    function renderDetails() {
        const panel = $('mesh-details')
        if (!panel) return
        panel.hidden = !view.detailsOpen
        if (!view.detailsOpen || !view.graph) return
        keepFocus(panel, () => {
            renderSummary(view.graph)
            renderWarnings(view.graph)
            renderSelected(view.graph)
            renderList(view.graph)
        })
    }

    function setDetailsOpen(open) {
        view.detailsOpen = Boolean(open)
        localStorage.setItem('rcm_mesh_details', view.detailsOpen ? 'open' : 'closed')
        renderDetails()
        updateToolbar()
    }

    function updateToolbar() {
        const radial = view.layout === 'radial'
        const button = $('meshLayoutButton')
        if (button) {
            button.firstElementChild.textContent = radial ? '◎' : '🌳'
            button.querySelector('.btn-text').textContent = radial ? 'Radial' : 'Tree'
            button.title = radial ? 'Rings around the root. Click for a tree.' : 'A tree from the router down. Click for rings around the root.'
        }
        $('meshDetailsButton')?.setAttribute('aria-pressed', String(view.detailsOpen))
    }

    function setLayout(layout) {
        if (layout !== 'tree' && layout !== 'radial') return
        view.layout = layout
        localStorage.setItem('rcm_mesh_layout', layout)
        render()
        if (view.active) fit()
    }

    // ---------- pointer ----------

    function linkTooltip(key) {
        const node = view.graph?.nodes.get(key)
        if (!node?.parent) return null
        const kind = linkKind(node)
        const { record } = node
        const signal = quality(record.rssi)
        const lines = [`${nodeName(node)} → ${kind === 'uplink' ? 'the router' : nodeName(node.parent)}`]
        if (kind === 'group') lines.push(node.type === 'remote' ? 'Gateway unknown' : 'No parent reported')
        else lines.push(signal.name === 'unknown' ? 'Signal unknown' : `${record.rssi} dBm · ${signal.label}`)
        if (kind === 'espnow') lines.push(record.inferred ? 'ESP-NOW · gateway assumed: the only one enabled' : 'ESP-NOW')
        if (!record.online) lines.push(`Offline, seen ${formatDuration(age(record))} ago`)
        return lines
    }

    function showTooltip(key, event) {
        const tooltip = $('mesh-tooltip')
        const lines = tooltip && linkTooltip(key)
        if (!lines) return
        view.tooltip = key
        tooltip.replaceChildren(...lines.map((line, i) => h('div', { class: i ? '' : 'mesh-tooltip-title' }, line)))
        tooltip.hidden = false
        moveTooltip(event)
    }

    function moveTooltip(event) {
        const tooltip = $('mesh-tooltip')
        if (!tooltip || tooltip.hidden) return
        const point = viewportPoint(event.clientX, event.clientY)
        tooltip.style.left = `${Math.round(point.x + 14)}px`
        tooltip.style.top = `${Math.round(point.y + 14)}px`
    }

    function hideTooltip() {
        view.tooltip = null
        const tooltip = $('mesh-tooltip')
        if (tooltip) tooltip.hidden = true
    }

    // Cards move with the mouse for a closer look, until the tree next changes.
    function startDrag(event) {
        const card = event.target.closest('.mesh-node')
        if (!card || event.button !== 0) return
        const key = card.dataset.key
        if (!view.graph?.nodes.has(key)) return
        finishFlow()
        const origin = view.drawn.get(key)
        if (!origin) return
        const start = { x: event.clientX, y: event.clientY }
        let moving = false
        const move = e => {
            if (e.buttons === 0) return end()
            if (!moving && Math.hypot(e.clientX - start.x, e.clientY - start.y) < 5) return
            moving = true
            card.classList.add('mesh-dragging')
            const pos = { x: origin.x + (e.clientX - start.x) / zoomLevel, y: origin.y + (e.clientY - start.y) / zoomLevel }
            view.drawn.set(key, pos)
            view.target.set(key, pos)
            paint()
        }
        const end = () => {
            document.removeEventListener('mousemove', move)
            document.removeEventListener('mouseup', end)
            card.classList.remove('mesh-dragging')
        }
        document.addEventListener('mousemove', move)
        document.addEventListener('mouseup', end)
    }

    function bindEvents() {
        canvas.addEventListener('mousedown', startDrag)
        canvas.addEventListener('click', e => {
            if (isDragClick(e)) return
            const card = e.target.closest('.mesh-node')
            const link = e.target.closest('.mesh-link')
            if (card) select(card.dataset.key)
            else if (link) select(link.dataset.child)
        })
        canvas.addEventListener('keydown', e => {
            const card = e.target.closest?.('.mesh-node')
            if (card && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault()
                select(card.dataset.key)
            }
        })
        // Tabbing to a card off screen brings it into sight; a click, which
        // focuses it too, may be the start of a drag and leaves the view.
        canvas.addEventListener('focusin', e => {
            const card = e.target.closest?.('.mesh-node')
            if (card && keyboardFocus(card) && !inSight(card.dataset.key)) flyTo(card.dataset.key, { closer: false })
        })
        canvas.addEventListener('mouseover', e => {
            const link = e.target.closest?.('.mesh-link')
            if (link && link.dataset.child !== view.tooltip) showTooltip(link.dataset.child, e)
        })
        canvas.addEventListener('mousemove', e => { if (view.tooltip) moveTooltip(e) })
        canvas.addEventListener('mouseout', e => {
            if (e.target.closest?.('.mesh-link') && !e.relatedTarget?.closest?.('.mesh-link')) hideTooltip()
        })
        // rcm.js pans from anywhere on this view and so cancels the click a tap
        // would make; a short tap without movement selects, or clears on empty canvas.
        const wrapper = $('canvas-wrapper')
        let tap = null
        wrapper.addEventListener('touchstart', e => {
            const touch = e.touches[0]
            tap = e.touches.length === 1 ? { x: touch.clientX, y: touch.clientY, time: Date.now(), target: e.target } : null
        }, { passive: true })
        wrapper.addEventListener('touchmove', e => {
            const touch = e.touches[0]
            if (tap && (e.touches.length > 1 || Math.hypot(touch.clientX - tap.x, touch.clientY - tap.y) > 10)) tap = null
        }, { passive: true })
        wrapper.addEventListener('touchend', () => {
            const ended = tap
            tap = null
            if (!view.active || !ended || Date.now() - ended.time > 500) return
            const card = ended.target.closest?.('.mesh-node')
            const link = ended.target.closest?.('.mesh-link')
            if (card) select(card.dataset.key)
            else if (link) select(link.dataset.child)
            else if (!$('mesh-details')?.contains(ended.target)) clear()
        }, { passive: true })
        document.addEventListener('keydown', e => {
            if (e.key === 'Escape' && view.active && view.selected) clear()
        })
    }

    // ---------- interface for rcm.js and the toolbar ----------

    window.MeshView = {
        onStatus(msg) {
            const mesh = msg.mesh
            view.nodes = mesh && typeof mesh.nodes === 'object' && mesh.nodes ? mesh.nodes : {}
            view.serverNow = Number.isFinite(mesh?.now) ? mesh.now : Date.now() / 1000
            view.receivedAt = Date.now() / 1000
            render()
        },
        refresh: render,
        activate({ fit: fitView = false } = {}) {
            view.active = true
            if (fitView) view.pendingFit = true
            render()
        },
        deactivate() {
            view.active = false
            finishFlow()
            hideTooltip()
        },
        fit,
        clear,
        select,
        setLayout,
        toggleLayout() { setLayout(view.layout === 'tree' ? 'radial' : 'tree') },
        toggleDetails(open = !view.detailsOpen) { setDetailsOpen(open) },
        // Laid out card centres, for tests.
        positions: () => new Map(view.target)
    }
})()
