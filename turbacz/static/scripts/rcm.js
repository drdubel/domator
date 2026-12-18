// ============================================
// RELAY CONTROL MANAGER (RCM)
// Main application for managing switches and relays
// ============================================

// ========== GLOBAL STATE ==========
const State = {
    // Core instances
    jsPlumb: null,
    wsManager: null,

    // Device collections
    switches: {},
    relays: {},
    connections: {},
    lights: {},

    // Status tracking
    devicesRssi: {},
    deviceRoles: loadCachedDeviceRoles(),
    zigbeeDevices: {},
    zigbeeStates: {},
    pingTimes: {},
    onlineRelays: new Set(),
    onlineSwitches: new Set(),
    upToDateDevices: {},
    hiddenDevices: new Set(),
    root_id: null,

    // UI state
    pendingClicks: new Set(),
    buttonHighlightTimers: new Map(),
    currentEditTarget: null,
    highlightedDevice: null,
    isLoadingConnections: false,
    configurationVersion: 0,
    pendingConnectionRemovals: new Map(),
    isCardDragging: false,

    // Caching
    cachedElements: {},
    connectionLookupMap: {},

    // Button types: 0 = momentary, 1 = toggle
    buttonTypes: {},

    // Hidden buttons: Set of 'switchId-buttonId'
    hiddenButtons: new Set(),
    autoHiddenButtons: new Set(),
    revealedAutoButtons: new Set(),

    // Blind pairs: relay_id (as string) -> [[power_id, direction_id], ...]
    blindPairs: {},

    // Blind linking mode source: {relayId, outputId} or null
    blindLinkSource: null,

    // Connections drawn while the current selection is active; shown in their own colour.
    newConnections: new Set(),

    // Gateway toggles awaiting confirmation: switch id (string) -> {enabled, timer}
    gatewayPending: new Map(),

    // mmWave presence sensors: switch id -> configuration last reported by the radar (or null)
    presenceSensors: {},
    // switch id -> {presence, distance (cm), radar}
    presenceStates: {},
    // Open sensor dialog: {id, draft, dirty, energy, calibrating, live, liveTimer,
    // schedule, scheduleDirty, schedulePending} or null
    presenceModal: null,
    // Sensor commands awaiting a configuration report: switch id (string) -> {action, timer}
    presencePending: new Map(),
    // switch id -> daily pause {from, to} stored in Turbacz, or null
    presenceSchedules: {},
    // The home's time zone, today's sunrise and sunset ('HH:MM', null without a
    // location) and the town they are for when found from the IP address
    presenceToday: { zone: '', sunrise: null, sunset: null, ipPlace: null }
}

// Browser detection for performance optimizations
const isFirefox = navigator.userAgent.toLowerCase().includes('firefox')
if (isFirefox) {
    document.documentElement.classList.add('firefox')
}

const SETTINGS_STORAGE_KEY = 'rcm_settings'
const AVAILABLE_COLOR_PALETTES = ['midnight', 'forest', 'amber', 'arctic']
const DEFAULT_SETTINGS = {
    colorPalette: 'midnight',
    showAutoOffControls: false,
    persistHiddenDevicesOnReload: false,
    showDeviceMetrics: true,
    confirmBeforeDelete: true,
    showToastNotifications: true,
    enableButtonHighlightAnimation: true,
    rememberCanvasView: true
}

function loadSettings() {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY)
    if (!raw) {
        return { ...DEFAULT_SETTINGS }
    }

    try {
        const parsed = JSON.parse(raw)
        const merged = { ...DEFAULT_SETTINGS, ...parsed }

        // Backward compatibility with older palette key.
        if (merged.colorPalette === 'ember') {
            merged.colorPalette = 'amber'
        }

        if (!AVAILABLE_COLOR_PALETTES.includes(merged.colorPalette)) {
            merged.colorPalette = DEFAULT_SETTINGS.colorPalette
        }
        return merged
    } catch (error) {
        console.warn('Failed to parse RCM settings, using defaults', error)
        return { ...DEFAULT_SETTINGS }
    }
}

let appSettings = loadSettings()

function saveSettings() {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(appSettings))
}

function applySettingsToUI() {
    const palette = AVAILABLE_COLOR_PALETTES.includes(appSettings.colorPalette)
        ? appSettings.colorPalette
        : DEFAULT_SETTINGS.colorPalette
    document.body.setAttribute('data-color-palette', palette)

    document.body.classList.toggle('hide-auto-off-controls', !appSettings.showAutoOffControls)
    document.body.classList.toggle('hide-device-metrics', !appSettings.showDeviceMetrics)
}

function syncSettingsForm() {
    const paletteField = document.getElementById('settingsColorPalette')
    if (paletteField) {
        const palette = AVAILABLE_COLOR_PALETTES.includes(appSettings.colorPalette)
            ? appSettings.colorPalette
            : DEFAULT_SETTINGS.colorPalette
        paletteField.value = palette
    }

    const fields = {
        settingsShowAutoOffControls: appSettings.showAutoOffControls,
        settingsPersistHiddenDevicesOnReload: appSettings.persistHiddenDevicesOnReload,
        settingsShowDeviceMetrics: appSettings.showDeviceMetrics,
        settingsConfirmBeforeDelete: appSettings.confirmBeforeDelete,
        settingsShowToastNotifications: appSettings.showToastNotifications,
        settingsEnableButtonHighlightAnimation: appSettings.enableButtonHighlightAnimation,
        settingsRememberCanvasView: appSettings.rememberCanvasView
    }

    Object.entries(fields).forEach(([id, value]) => {
        const element = document.getElementById(id)
        if (element) {
            element.checked = Boolean(value)
        }
    })
}

function syncHiddenDevicesStorage() {
    if (appSettings.persistHiddenDevicesOnReload) {
        saveHiddenDevices()
        return
    }
    localStorage.removeItem('rcm_hidden_devices')
}

function showSettingsModal() {
    syncSettingsForm()
    document.getElementById('settingsModal').classList.add('active')
    bindModalShortcuts('settingsModal', () => saveSettingsFromModal())
}

function closeSettingsModal() {
    closeModal('settingsModal')
}

function saveSettingsFromModal() {
    const getChecked = (id) => {
        const element = document.getElementById(id)
        return element ? element.checked : false
    }

    const selectedPaletteField = document.getElementById('settingsColorPalette')
    const selectedPalette = selectedPaletteField ? selectedPaletteField.value : DEFAULT_SETTINGS.colorPalette

    appSettings = {
        colorPalette: AVAILABLE_COLOR_PALETTES.includes(selectedPalette)
            ? selectedPalette
            : DEFAULT_SETTINGS.colorPalette,
        showAutoOffControls: getChecked('settingsShowAutoOffControls'),
        persistHiddenDevicesOnReload: getChecked('settingsPersistHiddenDevicesOnReload'),
        showDeviceMetrics: getChecked('settingsShowDeviceMetrics'),
        confirmBeforeDelete: getChecked('settingsConfirmBeforeDelete'),
        showToastNotifications: getChecked('settingsShowToastNotifications'),
        enableButtonHighlightAnimation: getChecked('settingsEnableButtonHighlightAnimation'),
        rememberCanvasView: getChecked('settingsRememberCanvasView')
    }

    saveSettings()
    applySettingsToUI()
    syncHiddenDevicesStorage()

    if (!appSettings.rememberCanvasView) {
        localStorage.removeItem('rcm_canvas_view')
    }

    if (!appSettings.persistHiddenDevicesOnReload) {
        hiddenDevices = new Set()
    }

    closeSettingsModal()
    showToast('Settings saved')
}

function resetSettingsToDefaults() {
    appSettings = { ...DEFAULT_SETTINGS }
    saveSettings()
    applySettingsToUI()
    syncSettingsForm()
    syncHiddenDevicesStorage()

    showToast('Settings reset to defaults')
}

// ========== CANVAS VIEW & ZOOM SYSTEM ==========
const CanvasView = {
    // Constants
    DEFAULT_ZOOM: 0.4,
    DEVICE_CENTER_X: 25000,
    DEVICE_CENTER_Y: 25000,
    MIN_ZOOM: 0.05,
    MAX_ZOOM: 3,

    // State
    zoomLevel: 0.4,
    panX: 0,
    panY: 0,
    isPanning: false,
    isPinching: false,
    startX: 0,
    startY: 0,
    lastPinchDistance: 0,
    lastDisplayedZoom: -1,

    // DOM elements
    canvasElement: null,
    zoomLevelElement: null,

    init() {
        if (!appSettings.rememberCanvasView) {
            this.zoomLevel = this.DEFAULT_ZOOM
            this.panX = this.getDefaultPanX()
            this.panY = this.getDefaultPanY()
            return
        }

        const saved = localStorage.getItem('rcm_canvas_view')
        if (saved) {
            const view = JSON.parse(saved)
            this.zoomLevel = view.zoomLevel || this.DEFAULT_ZOOM
            this.panX = view.panX !== undefined ? view.panX : this.getDefaultPanX()
            this.panY = view.panY !== undefined ? view.panY : this.getDefaultPanY()
        } else {
            this.zoomLevel = this.DEFAULT_ZOOM
            this.panX = this.getDefaultPanX()
            this.panY = this.getDefaultPanY()
        }
    },

    getDefaultPanX() {
        const viewportCenterX = window.innerWidth / 2
        return viewportCenterX - (this.DEVICE_CENTER_X * this.DEFAULT_ZOOM)
    },

    getDefaultPanY() {
        const viewportCenterY = (window.innerHeight - 90) / 2
        return viewportCenterY - (this.DEVICE_CENTER_Y * this.DEFAULT_ZOOM)
    },

    save() {
        localStorage.setItem('rcm_canvas_view', JSON.stringify({
            zoomLevel: this.zoomLevel,
            panX: this.panX,
            panY: this.panY
        }))
    }
}

// Initialize canvas view
CanvasView.init()

// Legacy variables for compatibility
let jsPlumbInstance = State.jsPlumb
let switches = State.switches
let relays = State.relays
let connections = State.connections
let lights = State.lights
let devices_rssi = State.devicesRssi
let devices_ping_times = State.pingTimes
let online_relays = State.onlineRelays
let online_switches = State.onlineSwitches
let up_to_date_devices = State.upToDateDevices
let hiddenDevices = State.hiddenDevices
let pendingClicks = State.pendingClicks
let currentEditTarget = State.currentEditTarget
let highlightedDevice = State.highlightedDevice
let isLoadingConnections = State.isLoadingConnections
let cachedElements = State.cachedElements
let connectionLookupMap = State.connectionLookupMap
let buttonTypes = State.buttonTypes
let hiddenButtons = State.hiddenButtons
let zoomLevel = CanvasView.zoomLevel
let panX = CanvasView.panX
let panY = CanvasView.panY
let isPanning = CanvasView.isPanning
let isPinching = CanvasView.isPinching
let startX = CanvasView.startX
let startY = CanvasView.startY
let lastPinchDistance = CanvasView.lastPinchDistance
let canvasElement = CanvasView.canvasElement
let zoomLevelElement = CanvasView.zoomLevelElement
let lastDisplayedZoom = CanvasView.lastDisplayedZoom
let isCardDragging = State.isCardDragging
let root_id = State.root_id

const API_BASE_URL = window.location.origin
// Initialize WebSocket manager
const wsManager = new WebSocketManager('/rcm/ws/', function (event) {
    const msg = JSON.parse(event.data)

    // Handle different message types
    if (msg.type === "error") {
        if (/gateway/i.test(msg.message || '')) clearGatewayPending()
        if (/presence/i.test(msg.message || '')) clearPresencePending()
        for (const device of Object.values(State.zigbeeDevices)) applyZigbeeControls(device)
        showToast(msg.message || 'Gateway request failed', true)
        return
    }
    if (msg.type === "zigbee_devices") {
        State.zigbeeDevices = msg.devices || {}
        for (const device of Object.values(State.zigbeeDevices)) applyZigbeeControls(device)
        return
    }
    if (msg.type === "zigbee_state") {
        State.zigbeeStates[msg.switch_id] = { ...State.zigbeeStates[msg.switch_id], ...msg.state }
        const device = State.zigbeeDevices[msg.switch_id]
        if (device) applyZigbeeControls(device)
        return
    }
    if (msg.type === "update") {
        loadConfiguration()
        return
    }

    if (msg.type === "presence_config") {
        onPresenceConfig(msg.switch_id, msg.config)
        return
    }
    if (msg.type === "presence_live") {
        onPresenceLive(msg)
        return
    }
    if (msg.type === "presence_schedule") {
        onPresenceSchedule(msg.switch_id, msg.schedule)
        return
    }
    if (msg.type === "presence_state") {
        const { type, switch_id: switchId, ...fields } = msg
        State.presenceStates[switchId] = { ...State.presenceStates[switchId], ...fields }
        updatePresenceStatus(switchId)
        return
    }

    if (msg.type === "light_state") {
        pendingClicks.delete(`${msg.relay_id}-${msg.output_id}`)
        lights[`${msg.relay_id}-${msg.output_id}`] = msg.state
        updateLightUI(msg.relay_id, msg.output_id, msg.state)
        return
    }

    if (msg.type === "online_status") {
        online_relays = new Set(msg.online_relays)
        online_switches = new Set(msg.online_switches)
        up_to_date_devices = msg.up_to_date_devices || {}
        root_id = msg.root_id || null
        devices_rssi = msg.devices_rssi || {}
        devices_ping_times = msg.ping_times || {}
        State.root_id = root_id
        State.onlineRelays = online_relays
        State.onlineSwitches = online_switches
        State.upToDateDevices = up_to_date_devices
        State.devicesRssi = devices_rssi
        State.deviceRoles = msg.device_roles || {}
        cacheDeviceRoles(State.deviceRoles)
        resolveGatewayPending()
        updateGatewayControls()
        State.pingTimes = devices_ping_times
        State.presenceStates = msg.presence_states || {}
        clearRootHighlight()
        highlightRoot()
        updateOnlineStatus()
        Object.keys(State.presenceSensors).forEach(updatePresenceStatus)
        window.MeshView?.onStatus(msg)
        return
    }

    if (msg.type === "switch_state" && msg.switch_id && msg.button_id) {
        if (appSettings.enableButtonHighlightAnimation) {
            highlightButton(msg.switch_id, msg.button_id)
        }
        return
    }
})

// Connect and start connection monitoring
wsManager.connect()
wsManager.startConnectionCheck()

// Clicks that end a drag (panning, moving a card, drawing a connection) must not
// change the selection, so remember where the mouse went down.
let pointerDownPosition = null
document.addEventListener('mousedown', e => {
    pointerDownPosition = { x: e.clientX, y: e.clientY }
}, true)

function isDragClick(e) {
    return Boolean(pointerDownPosition)
        && Math.hypot(e.clientX - pointerDownPosition.x, e.clientY - pointerDownPosition.y) > 5
}

function showLoading() {
    document.getElementById('loading').classList.add('active')
}

function hideLoading() {
    document.getElementById('loading').classList.remove('active')
}

// =================== PAN/ZOOM SYSTEM ===================
// Connectors are SVG children of #canvas, so panning and zooming is a pure CSS
// transform: jsPlumb only needs the zoom factor for drag maths and never has to
// repaint. While the view moves, the canvas layer gets will-change so frames are
// composited instead of re-rasterised; dropping it afterwards re-renders text
// crisply at the final scale.

const GRID_SPACING = 30
const GRID_MIN_SPACING = 12
const INTERACTION_SETTLE_MS = 160
const ZOOMED_OUT_BELOW = 0.45
let wrapperElement = null
let gridElement = null
let renderFrame = null
let interactionTimer = null
let viewAnimation = null

// The wiring canvas and the mesh view (rcm-mesh.js) share the viewport, the dot
// grid and this pan/zoom code. Each has its own canvas element and keeps its own
// zoom and position.
const CANVAS_VIEWS = {
    connections: { canvas: 'canvas', storageKey: 'rcm_canvas_view', hash: '' },
    mesh: { canvas: 'mesh-canvas', storageKey: 'rcm_mesh_view', hash: '#mesh' }
}
let activeView = 'connections'
const viewPositions = {}
if (location.hash === '#mesh') document.body.dataset.rcmView = 'mesh' // no flash of the wiring tools

// jsdom has no animation frames; run the callback immediately there.
function nextFrame(callback) {
    if (typeof requestAnimationFrame !== 'function') {
        callback()
        return null
    }
    return requestAnimationFrame(callback)
}

function cancelFrame(id) {
    if (id && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
}

function clampZoom(value) {
    return Math.min(Math.max(value, CanvasView.MIN_ZOOM), CanvasView.MAX_ZOOM)
}

function updateZoomDisplay() {
    const displayZoom = Math.round(zoomLevel * 100)
    if (displayZoom !== lastDisplayedZoom && zoomLevelElement) {
        zoomLevelElement.textContent = `${displayZoom}%`
        lastDisplayedZoom = displayZoom
    }
}

function renderView() {
    cancelFrame(renderFrame)
    renderFrame = null
    if (!canvasElement) return
    canvasElement.style.transform = `translate3d(${panX}px, ${panY}px, 0) scale(${zoomLevel})`
    // Small print, such as the mesh view's signal labels, goes once it is unreadable.
    wrapperElement?.classList.toggle('zoomed-out', zoomLevel < ZOOMED_OUT_BELOW)
    if (gridElement) {
        // The dot grid is a viewport-sized layer moved and scaled by transform only;
        // it repaints just when the dot spacing switches between power-of-two levels.
        let spacing = GRID_SPACING * zoomLevel
        while (spacing < GRID_MIN_SPACING) spacing *= 2
        const level = GRID_MIN_SPACING * 2 ** Math.floor(Math.log2(spacing / GRID_MIN_SPACING))
        if (gridElement._level !== level) {
            gridElement._level = level
            gridElement.style.backgroundSize = `${level}px ${level}px`
        }
        const offset = value => ((value % spacing) + spacing) % spacing - spacing
        gridElement.style.transform =
            `translate3d(${offset(panX)}px, ${offset(panY)}px, 0) scale(${spacing / level})`
    }
    updateZoomDisplay()
}

function scheduleRender() {
    if (renderFrame || !canvasElement) return
    renderFrame = nextFrame(() => {
        renderFrame = null
        renderView()
    })
}

function applyVisualTransform() {
    renderView()
}

// Firefox re-rasterises each of jsPlumb's per-connection SVGs at every new scale,
// which made zooming stutter. While the scale changes, the lines are drawn from two
// merged SVGs instead (normal and highlighted layers). They hold identical copies
// of the paths, so the swap is invisible; the originals return once zooming stops.
let zoomLineLayers = null

function showZoomLineLayers() {
    if (!isFirefox || zoomLineLayers || !canvasElement || activeView !== 'connections') return
    const NS = 'http://www.w3.org/2000/svg'
    const layer = zIndex => {
        const svg = document.createElementNS(NS, 'svg')
        svg.setAttribute('class', 'zoom-line-layer')
        svg.style.zIndex = String(zIndex)
        return svg
    }
    const normal = layer(50), highlighted = layer(10100)
    canvasElement.querySelectorAll('svg.jtk-connector, svg._jsPlumb_connector').forEach(svg => {
        const style = getComputedStyle(svg)
        if (style.display === 'none' || style.visibility === 'hidden') return
        const group = document.createElementNS(NS, 'g')
        group.setAttribute('transform',
            `translate(${parseFloat(svg.style.left) || 0},${parseFloat(svg.style.top) || 0})`)
        if (style.opacity !== '1') group.setAttribute('opacity', style.opacity)
        for (const child of svg.children) group.appendChild(child.cloneNode(true))
        ;(svg.classList.contains('highlighted') ? highlighted : normal).appendChild(group)
    })
    canvasElement.append(normal, highlighted)
    zoomLineLayers = [normal, highlighted]
    wrapperElement?.classList.add('lines-proxied')
}

function hideZoomLineLayers() {
    if (!zoomLineLayers) return
    wrapperElement?.classList.remove('lines-proxied')
    zoomLineLayers.forEach(layer => layer.remove())
    zoomLineLayers = null
}

// zooming: the scale changes during this gesture.
function beginInteraction(zooming = false) {
    clearTimeout(interactionTimer)
    interactionTimer = null
    wrapperElement?.classList.add('interacting')
    if (zooming) showZoomLineLayers()
}

function settleInteraction(delay = INTERACTION_SETTLE_MS) {
    clearTimeout(interactionTimer)
    interactionTimer = setTimeout(() => {
        interactionTimer = null
        if (isPanning || isPinching || viewAnimation) return
        wrapperElement?.classList.remove('interacting')
        hideZoomLineLayers()
        syncJsPlumb()
        saveCanvasView()
    }, delay)
}

// Kept for touch handlers: start/finish a view gesture.
function suspendJsPlumb() {
    stopViewAnimation()
    beginInteraction()
}

function resumeJsPlumb() {
    renderView()
    syncJsPlumb()
    settleInteraction()
}

// jsPlumb keeps the wiring view's zoom while the mesh view is shown.
function syncJsPlumb() {
    if (activeView === 'connections') jsPlumbInstance?.setZoom(zoomLevel)
}

function viewportSize() {
    return {
        width: wrapperElement?.clientWidth || window.innerWidth,
        height: wrapperElement?.clientHeight || window.innerHeight - 90
    }
}

function viewportPoint(clientX, clientY) {
    const rect = wrapperElement ? wrapperElement.getBoundingClientRect() : { left: 0, top: 0 }
    return { x: clientX - rect.left, y: clientY - rect.top }
}

// Change zoom while keeping the canvas point under (centerX, centerY) still.
function setZoomAround(nextZoom, centerX, centerY) {
    const target = clampZoom(nextZoom)
    const ratio = target / zoomLevel
    panX = centerX - (centerX - panX) * ratio
    panY = centerY - (centerY - panY) * ratio
    zoomLevel = target
}

function stopViewAnimation() {
    if (!viewAnimation) return
    cancelFrame(viewAnimation.frame)
    viewAnimation = null
}

function finishViewAnimation() {
    viewAnimation = null
    renderView()
    settleInteraction()
}

// Ease toward a zoom level around a screen point; further wheel ticks only move the target.
function glideZoom(targetZoom, centerX, centerY) {
    targetZoom = clampZoom(targetZoom)
    if (viewAnimation?.type === 'glide') {
        Object.assign(viewAnimation, { targetZoom, centerX, centerY })
        return
    }
    stopViewAnimation()
    beginInteraction(true)
    const animation = viewAnimation = { type: 'glide', targetZoom, centerX, centerY, last: null, frame: null }
    const step = time => {
        if (viewAnimation !== animation) return
        const remaining = Math.log(animation.targetZoom / zoomLevel)
        if (time === undefined || Math.abs(remaining) < 0.002) {
            setZoomAround(animation.targetZoom, animation.centerX, animation.centerY)
            finishViewAnimation()
            return
        }
        const elapsed = animation.last === null ? 16.7 : Math.min(time - animation.last, 64)
        animation.last = time
        // Cover ~30% of the remaining distance per 60 Hz frame, independent of refresh rate.
        const progress = 1 - Math.pow(0.7, elapsed / 16.7)
        setZoomAround(zoomLevel * Math.exp(remaining * progress), animation.centerX, animation.centerY)
        renderView()
        animation.frame = nextFrame(step)
    }
    animation.frame = nextFrame(step)
}

// Animate to an absolute view, zooming geometrically around the viewport centre.
function animateViewTo(targetZoom, targetPanX, targetPanY, duration = 320) {
    stopViewAnimation()
    targetZoom = clampZoom(targetZoom)
    beginInteraction(Math.abs(Math.log(targetZoom / zoomLevel)) > 0.001)
    const { width, height } = viewportSize()
    const from = { zoom: zoomLevel, x: (width / 2 - panX) / zoomLevel, y: (height / 2 - panY) / zoomLevel }
    const to = { x: (width / 2 - targetPanX) / targetZoom, y: (height / 2 - targetPanY) / targetZoom }
    const animation = viewAnimation = { type: 'tween', start: null, frame: null }
    const step = time => {
        if (viewAnimation !== animation) return
        if (animation.start === null && time !== undefined) animation.start = time
        const t = time === undefined ? 1 : Math.min((time - animation.start) / duration, 1)
        if (t >= 1) {
            zoomLevel = targetZoom
            panX = targetPanX
            panY = targetPanY
            finishViewAnimation()
            return
        }
        const eased = 1 - Math.pow(1 - t, 3)
        zoomLevel = from.zoom * Math.pow(targetZoom / from.zoom, eased)
        panX = width / 2 - (from.x + (to.x - from.x) * eased) * zoomLevel
        panY = height / 2 - (from.y + (to.y - from.y) * eased) * zoomLevel
        renderView()
        animation.frame = nextFrame(step)
    }
    animation.frame = nextFrame(step)
}

// Immediate zoom used by pinch gestures and tests.
function zoomAtPoint(factor, centerX, centerY, commit = false) {
    stopViewAnimation()
    setZoomAround(zoomLevel * factor, centerX, centerY)
    if (commit) {
        renderView()
        syncJsPlumb()
        saveCanvasView()
        return
    }
    beginInteraction(true)
    scheduleRender()
    if (!isPinching) settleInteraction()
}

function resetZoom() {
    if (activeView === 'mesh') return window.MeshView?.fit()
    animateViewTo(CanvasView.DEFAULT_ZOOM, CanvasView.getDefaultPanX(), CanvasView.getDefaultPanY())
}

function zoomByStep(factor) {
    const { width, height } = viewportSize()
    const base = viewAnimation?.type === 'glide' ? viewAnimation.targetZoom : zoomLevel
    glideZoom(base * factor, width / 2, height / 2)
}

function zoomIn() { zoomByStep(1.25) }
function zoomOut() { zoomByStep(0.8) }

// ------------------- INIT PANNING / ZOOM -------------------
function initPanning() {
    const wrapper = wrapperElement = document.getElementById('canvas-wrapper')
    canvasElement = document.getElementById('canvas')
    gridElement = document.getElementById('canvas-grid')
    zoomLevelElement = document.getElementById('zoomLevel')

    // Focusing something on a card off screen scrolls even this overflow: hidden
    // box, which shifts the view away from panX/panY; only panning moves it.
    wrapper.addEventListener('scroll', () => {
        wrapper.scrollLeft = 0
        wrapper.scrollTop = 0
    })

    // ----------------- MOUSE PANNING -----------------
    wrapper.addEventListener('mousedown', e => {
        if (e.target !== wrapper && e.target !== canvasElement) return
        stopViewAnimation()
        isPanning = true
        startX = e.clientX - panX
        startY = e.clientY - panY
        wrapper.classList.add('grabbing')
        beginInteraction()
    })
    const endMousePan = () => {
        if (!isPanning) return
        isPanning = false
        wrapper.classList.remove('grabbing')
        renderView()
        settleInteraction()
    }
    document.addEventListener('mousemove', e => {
        if (!isPanning) return
        // The button was released outside the window, so mouseup never arrived.
        if (e.buttons === 0) return endMousePan()
        panX = e.clientX - startX
        panY = e.clientY - startY
        scheduleRender()
    })
    document.addEventListener('mouseup', endMousePan)
    window.addEventListener('blur', endMousePan)

    // ----------------- CANVAS CLICK (CLEAR HIGHLIGHTS) -----------------
    wrapper.addEventListener('click', e => {
        // Only clear highlights if clicking directly on wrapper or canvas (not on devices)
        if ((e.target === wrapper || e.target === canvasElement) && !isDragClick(e)) {
            clearCanvasSelection()
        }
    })

    // Mesh cards cannot be moved by touch, so a finger anywhere on that view pans it.
    const isPanSurface = target => target === wrapper || target === canvasElement
        || (activeView === 'mesh' && canvasElement.contains(target))

    // ----------------- TOUCH PANNING / PINCH -----------------
    wrapper.addEventListener('touchstart', e => {
        if (e.touches.length === 1 && isPanSurface(e.target)) {
            isPanning = true
            const touch = e.touches[0]
            startX = touch.clientX - panX
            startY = touch.clientY - panY
            wrapper.classList.add('grabbing')
            suspendJsPlumb()
            e.preventDefault()
        }
        if (e.touches.length === 2) {
            isPinching = true
            isPanning = false
            wrapper.classList.remove('grabbing')
            const t1 = e.touches[0], t2 = e.touches[1]
            lastPinchDistance = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY)
            suspendJsPlumb()
            e.preventDefault()
        }
    }, { passive: false })

    document.addEventListener('touchmove', e => {
        if (isPanning && e.touches.length === 1) {
            const touch = e.touches[0]
            panX = touch.clientX - startX
            panY = touch.clientY - startY
            scheduleRender()
            e.preventDefault()
        }
        if (isPinching && e.touches.length === 2) {
            const t1 = e.touches[0], t2 = e.touches[1]
            const distance = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY)
            if (lastPinchDistance > 0) {
                const center = viewportPoint((t1.clientX + t2.clientX) / 2, (t1.clientY + t2.clientY) / 2)
                zoomAtPoint(distance / lastPinchDistance, center.x, center.y, false)
            }
            lastPinchDistance = distance
            e.preventDefault()
        }
    }, { passive: false })

    document.addEventListener('touchend', () => {
        if (isPanning) {
            isPanning = false
            wrapper.classList.remove('grabbing')
            resumeJsPlumb()
        }
        if (isPinching) {
            isPinching = false
            lastPinchDistance = 0
            resumeJsPlumb()
        }
    })

    // ----------------- TOUCH CLICK (CLEAR HIGHLIGHTS) -----------------
    let touchStartTarget = null
    wrapper.addEventListener('touchstart', e => {
        if (e.touches.length === 1) {
            touchStartTarget = e.target
        }
    }, { passive: true })

    wrapper.addEventListener('touchend', e => {
        // Only clear highlights if tap on wrapper or canvas (not on devices or during pan/pinch)
        if (e.changedTouches.length === 1 &&
            touchStartTarget === e.target &&
            (e.target === wrapper || e.target === canvasElement) &&
            !isPanning && !isPinching) {
            clearCanvasSelection()
        }
        touchStartTarget = null
    }, { passive: true })

    // ----------------- WHEEL / TRACKPAD ZOOM -----------------
    wrapper.addEventListener('wheel', e => {
        e.preventDefault()
        let delta = e.deltaY
        if (e.deltaMode === 1) delta *= 33 // lines (Firefox mouse wheels)
        else if (e.deltaMode === 2) delta *= viewportSize().height // pages
        if (!delta) return
        delta = Math.max(-240, Math.min(240, delta))
        const { x, y } = viewportPoint(e.clientX, e.clientY)
        if (e.ctrlKey || Math.abs(delta) < 40) {
            // Trackpad pinch or fine scrolling: follow the gesture directly.
            stopViewAnimation()
            beginInteraction(true)
            setZoomAround(zoomLevel * Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.002)), x, y)
            scheduleRender()
            settleInteraction()
        } else {
            // Mouse wheel notches: glide so each step does not jump.
            const base = viewAnimation?.type === 'glide' ? viewAnimation.targetZoom : zoomLevel
            glideZoom(base * Math.exp(-delta * 0.002), x, y)
        }
    }, { passive: false })

    // ----------------- INITIAL VIEW -----------------
    renderView()
    syncJsPlumb()
    // /rcm#mesh opens the mesh view.
    const viewFromHash = () => setCanvasView(location.hash === '#mesh' ? 'mesh' : 'connections')
    window.addEventListener('hashchange', viewFromHash)
    viewFromHash()
}

// Save/Load canvas view
function saveCanvasView() {
    if (!appSettings.rememberCanvasView) {
        return
    }

    localStorage.setItem(CANVAS_VIEWS[activeView].storageKey, JSON.stringify({
        zoomLevel: zoomLevel,
        panX: panX,
        panY: panY
    }))
}

function savedCanvasView(name) {
    if (!appSettings.rememberCanvasView) return null
    try {
        const view = JSON.parse(localStorage.getItem(CANVAS_VIEWS[name].storageKey))
        if ([view?.zoomLevel, view?.panX, view?.panY].every(Number.isFinite)) return view
    } catch {
        // Unreadable: start from the default view.
    }
    return null
}

// Show the wiring canvas ('connections') or the mesh view ('mesh').
function setCanvasView(name) {
    if (!CANVAS_VIEWS[name] || !wrapperElement) return
    document.body.dataset.rcmView = name
    document.querySelectorAll('[data-view-switch]').forEach(button => {
        button.setAttribute('aria-pressed', String(button.dataset.viewSwitch === name))
    })
    if (location.hash !== CANVAS_VIEWS[name].hash) {
        history.replaceState(history.state, '', location.pathname + location.search + CANVAS_VIEWS[name].hash)
    }
    if (name === activeView) return
    stopViewAnimation()
    clearTimeout(interactionTimer)
    interactionTimer = null
    isPanning = isPinching = false
    wrapperElement.classList.remove('interacting', 'grabbing')
    hideZoomLineLayers()
    viewPositions[activeView] = { zoomLevel, panX, panY }
    saveCanvasView()
    activeView = name
    canvasElement = document.getElementById(CANVAS_VIEWS[name].canvas)
    const view = viewPositions[name] || savedCanvasView(name)
    if (view) ({ zoomLevel, panX, panY } = view)
    if (name === 'mesh') window.MeshView?.activate({ fit: !view })
    else window.MeshView?.deactivate()
    renderView()
    syncJsPlumb()
}

// Move the wiring view, or remember where to while the mesh view is shown.
function moveConnectionsView(zoom, x, y) {
    if (activeView === 'connections') animateViewTo(zoom, x, y)
    else viewPositions.connections = { zoomLevel: clampZoom(zoom), panX: x, panY: y }
}

// Clicking empty canvas ends the selection of whichever view is shown.
function clearCanvasSelection() {
    if (activeView === 'mesh') window.MeshView?.clear()
    else clearHighlights()
}

// Mesh view: select a device's card in the wiring view and bring it into sight.
function showDeviceInConnections(deviceId, deviceType) {
    setCanvasView('connections')
    const relay = deviceType === 'relay8' || deviceType === 'relay16'
    const element = document.getElementById(`${relay ? 'relay' : 'switch'}-${deviceId}`)
        || document.getElementById(`${relay ? 'switch' : 'relay'}-${deviceId}`)
    if (!element || element.style.display === 'none') {
        showToast('This device has no card shown in Connections', true)
        return
    }
    highlightDevice(element.id)
    const x = (parseFloat(element.style.left) || 0) + element.offsetWidth / 2
    const y = (parseFloat(element.style.top) || 0) + element.offsetHeight / 2
    const { width, height } = viewportSize()
    const zoom = Math.max(zoomLevel, 0.6)
    animateViewTo(zoom, width / 2 - x * zoom, height / 2 - y * zoom)
}

// Save/Load device positions
function saveDevicePositions() {
    const positions = {}

    for (let switchId in switches) {
        const element = document.getElementById(`switch-${switchId}`)
        if (element) {
            positions[`switch-${switchId}`] = {
                x: parseInt(element.style.left),
                y: parseInt(element.style.top)
            }
        }
    }

    for (let relayId in relays) {
        const element = document.getElementById(`relay-${relayId}`)
        if (element) {
            positions[`relay-${relayId}`] = {
                x: parseInt(element.style.left),
                y: parseInt(element.style.top)
            }
        }
    }

    localStorage.setItem('rcm_device_positions', JSON.stringify(positions))
}

function loadDevicePositions() {
    const saved = localStorage.getItem('rcm_device_positions')
    return saved ? JSON.parse(saved) : {}
}

function getSavedPosition(deviceId, defaultX, defaultY) {
    const positions = loadDevicePositions()
    return positions[deviceId] || { x: defaultX, y: defaultY }
}

function resetAllPositions() {
    if (!confirm('Reset positions to columns with switches on the left and relays on the right?')) return

    localStorage.removeItem('rcm_device_positions')
    arrangeDevices('columns')
}

const ARRANGEMENT_STYLES = ['columns', 'grid', 'paired', 'connections']
const ARRANGEMENT_LABELS = { columns: 'Columns', grid: 'Grid', paired: 'Paired', connections: 'Connections' }
let arrangementStyle = localStorage.getItem('rcm_arrangement_style')

function updateArrangementButton() {
    const button = document.getElementById('arrangeDevicesButton')
    if (!button) return
    const index = ARRANGEMENT_STYLES.indexOf(arrangementStyle)
    const next = ARRANGEMENT_STYLES[(index + 1) % ARRANGEMENT_STYLES.length]
    button.querySelector('.btn-text').textContent = index < 0 ? 'Arrange' : `Arrange: ${ARRANGEMENT_LABELS[arrangementStyle]}`
    button.title = `Cycle device layouts. Next: ${ARRANGEMENT_LABELS[next]}. Paired places relay switches beside their relays; Connections groups connected devices.`
}

function cycleDeviceArrangement() {
    const index = ARRANGEMENT_STYLES.indexOf(arrangementStyle)
    arrangeDevices(ARRANGEMENT_STYLES[(index + 1) % ARRANGEMENT_STYLES.length])
}

function arrangeDevices(style = 'columns', { preserveSaved = false, focus = true } = {}) {
    if (!ARRANGEMENT_STYLES.includes(style)) style = 'columns'
    const saved = preserveSaved ? loadDevicePositions() : {}
    const cards = type => [...document.querySelectorAll(`.${type}-box`)]
        .filter(el => el.style.display !== 'none' && !hiddenDevices.has(el.id))
        .sort((a, b) => Number(a.id.split('-')[1]) - Number(b.id.split('-')[1]))
    const left = cards('switch')
    const right = cards('relay')
    const all = [...left, ...right]
    if (!all.length) return
    const gap = 60
    const columnGap = 240
    const width = Math.max(280, ...all.map(el => el.offsetWidth))
    const height = el => el.offsetHeight || 200
    const startY = CanvasView.DEVICE_CENTER_Y
    const place = (el, x, y) => {
        if (!el || saved[el.id]) return
        el.style.left = `${x}px`
        el.style.top = `${y}px`
    }
    const switchesById = new Map(left.map(el => [el.id.split('-')[1], el]))
    const cardWidth = el => el.offsetWidth || width
    const units = []
    const unitByCard = new Map()
    right.forEach(relay => {
        const sw = switchesById.get(relay.id.split('-')[1])
        const unit = { cards: sw ? [relay, sw] : [relay], relay: true,
            width: cardWidth(relay) + (sw ? 24 + cardWidth(sw) : 0),
            height: Math.max(height(relay), sw ? height(sw) : 0), neighbors: new Set() }
        units.push(unit)
        unit.cards.forEach(el => unitByCard.set(el.id, unit))
    })
    left.filter(sw => !unitByCard.has(sw.id)).forEach(sw => {
        const unit = { cards: [sw], relay: false, width: cardWidth(sw), height: height(sw), neighbors: new Set() }
        units.push(unit)
        unitByCard.set(sw.id, unit)
    })
    for (const [switchId, buttons] of Object.entries(connections)) {
        const source = unitByCard.get(`switch-${switchId}`)
        if (!source) continue
        for (const targets of Object.values(buttons)) {
            for (const { relayId } of targets) {
                const target = unitByCard.get(`relay-${relayId}`)
                if (!target || source === target) continue
                source.neighbors.add(target)
                target.neighbors.add(source)
            }
        }
    }
    const scoreLayout = positions => {
        const minX = Math.min(...positions.map(p => p.x))
        const minY = Math.min(...positions.map(p => p.y))
        const footprintWidth = Math.max(...positions.map(p => p.x + cardWidth(p.el))) - minX
        const footprintHeight = Math.max(...positions.map(p => p.y + height(p.el))) - minY
        return { positions, width: footprintWidth, height: footprintHeight,
            score: Math.abs(Math.log((footprintWidth / footprintHeight) / (16 / 9))) }
    }
    const buildUnitLayout = (members, columns) => {
        const positions = []
        const groups = [members.filter(unit => !unit.relay), members.filter(unit => unit.relay)]
        let x = 0
        groups.forEach(group => {
            if (!group.length) return
            const slotWidth = Math.max(...group.map(unit => unit.width))
            let y = 0
            for (let i = 0; i < group.length; i += columns) {
                const row = group.slice(i, i + columns)
                row.forEach((unit, col) => {
                    let cardX = x + col * (slotWidth + gap)
                    unit.cards.forEach(el => {
                        positions.push({ el, x: cardX, y })
                        cardX += cardWidth(el) + 24
                    })
                })
                y += Math.max(...row.map(unit => unit.height)) + gap
            }
            x += Math.min(columns, group.length) * (slotWidth + gap) - gap + columnGap
        })
        return scoreLayout(positions)
    }
    const bestUnitLayout = members => {
        let best = buildUnitLayout(members, 1)
        for (let columns = 2; columns <= members.length; columns++) {
            const candidate = buildUnitLayout(members, columns)
            if (candidate.score < best.score) best = candidate
        }
        return best
    }
    let clusters = []
    if (style === 'connections') {
        const visited = new Set()
        units.forEach(unit => {
            if (visited.has(unit)) return
            const members = [unit]
            visited.add(unit)
            for (let i = 0; i < members.length; i++) {
                members[i].neighbors.forEach(neighbor => {
                    if (!visited.has(neighbor)) {
                        visited.add(neighbor)
                        members.push(neighbor)
                    }
                })
            }
            // Order each side by its neighbors' average rank to reduce crossings.
            for (let pass = 0; pass < 6; pass++) {
                const ranks = new Map(members.map((member, index) => [member, index]))
                const rank = member => member.neighbors.size
                    ? [...member.neighbors].reduce((sum, neighbor) => sum + ranks.get(neighbor), 0) / member.neighbors.size
                    : ranks.get(member)
                members.sort((a, b) => Number(a.relay) - Number(b.relay) || rank(a) - rank(b))
            }
            clusters.push(bestUnitLayout(members))
        })
    }
    // Compare measured footprints to choose a layout closest to a widescreen view.
    const buildLayout = columns => {
        const positions = []
        const groupWidth = columns * width + (columns - 1) * gap
        const groupLeft = CanvasView.DEVICE_CENTER_X - groupWidth - columnGap / 2
        const add = (el, side, col, y) => {
            if (el) positions.push({ el, x: groupLeft + side * (groupWidth + columnGap) + col * (width + gap), y })
        }
        if (style === 'paired') {
            return buildUnitLayout(units, columns)
        } else if (style === 'connections') {
            let y = startY
            const clusterWidth = Math.max(...clusters.map(cluster => cluster.width))
            for (let i = 0; i < clusters.length; i += columns) {
                let rowHeight = 0
                clusters.slice(i, i + columns).forEach((cluster, col) => {
                    cluster.positions.forEach(p => positions.push({ el: p.el,
                        x: col * (clusterWidth + columnGap) + p.x, y: y + p.y }))
                    rowHeight = Math.max(rowHeight, cluster.height)
                })
                y += rowHeight + columnGap
            }
        } else {
            ;[left, right].forEach((group, side) => {
                if (style === 'columns') {
                    const rows = Math.ceil(group.length / columns)
                    for (let col = 0; col < columns; col++) {
                        let y = startY
                        group.slice(col * rows, (col + 1) * rows).forEach(el => {
                            add(el, side, col, y)
                            y += height(el) + gap
                        })
                    }
                } else {
                    let y = startY
                    for (let i = 0; i < group.length; i += columns) {
                        const row = group.slice(i, i + columns)
                        row.forEach((el, col) => add(el, side, col, y))
                        y += Math.max(...row.map(height)) + gap
                    }
                }
            })
        }
        return scoreLayout(positions)
    }
    let bestLayout = buildLayout(1)
    const maxColumns = style === 'paired' ? units.length : style === 'connections' ? clusters.length : Math.max(left.length, right.length)
    for (let columns = 2; columns <= maxColumns; columns++) {
        const candidate = buildLayout(columns)
        if (candidate.score < bestLayout.score) bestLayout = candidate
    }
    const layoutMinX = Math.min(...bestLayout.positions.map(p => p.x))
    const layoutMinY = Math.min(...bestLayout.positions.map(p => p.y))
    bestLayout.positions.forEach(({ el, x, y }) => place(el,
        CanvasView.DEVICE_CENTER_X - bestLayout.width / 2 + x - layoutMinX,
        startY + y - layoutMinY))
    // Update endpoint locations after moving their parent cards, repainting once.
    if (jsPlumbInstance) jsPlumbInstance.batch(() => all.forEach(el => jsPlumbInstance.revalidate(el)))
    if (focus) {
        const wrapper = document.getElementById('canvas-wrapper')
        const minX = Math.min(...all.map(el => parseFloat(el.style.left)))
        const maxX = Math.max(...all.map(el => parseFloat(el.style.left) + (el.offsetWidth || width)))
        const minY = Math.min(...all.map(el => parseFloat(el.style.top)))
        const maxY = Math.max(...all.map(el => parseFloat(el.style.top) + height(el)))
        const viewWidth = wrapper.clientWidth || window.innerWidth
        const viewHeight = wrapper.clientHeight || window.innerHeight - 120
        const fitZoom = Math.min(1, Math.max(CanvasView.MIN_ZOOM, Math.min((viewWidth - 80) / (maxX - minX), (viewHeight - 80) / (maxY - minY))))
        moveConnectionsView(fitZoom,
            viewWidth / 2 - (minX + maxX) / 2 * fitZoom,
            viewHeight / 2 - (minY + maxY) / 2 * fitZoom)
    }
    syncJsPlumb()
    if (!preserveSaved) {
        arrangementStyle = style
        localStorage.setItem('rcm_arrangement_style', style)
        saveDevicePositions()
    }
    updateArrangementButton()
}

// Color management
function saveDeviceColors() {
    const colors = {}

    for (let switchId in switches) {
        if (switches[switchId].color) {
            colors[`switch-${switchId}`] = switches[switchId].color
        }
    }

    localStorage.setItem('rcm_device_colors', JSON.stringify(colors))
    console.log('Device colors saved')
}

function loadDeviceColors() {
    const saved = localStorage.getItem('rcm_device_colors')
    return saved ? JSON.parse(saved) : {}
}

function getSavedColor(deviceId) {
    const colors = loadDeviceColors()
    return colors[deviceId] || null
}

// Hide/Show devices
function saveHiddenDevices() {
    localStorage.setItem('rcm_hidden_devices', JSON.stringify([...hiddenDevices]))
    console.log('Hidden devices saved')
}

function loadHiddenDevices() {
    const saved = localStorage.getItem('rcm_hidden_devices')
    return saved ? new Set(JSON.parse(saved)) : new Set()
}

// Hidden buttons management
function saveHiddenButtons() {
    localStorage.setItem('rcm_hidden_buttons', JSON.stringify([...hiddenButtons]))
    console.log('Hidden buttons saved')
}

function loadHiddenButtons() {
    const saved = localStorage.getItem('rcm_hidden_buttons')
    return saved ? new Set(JSON.parse(saved)) : new Set()
}

function isButtonHidden(switchId, buttonId) {
    const key = `${switchId}-${buttonId}`
    return hiddenButtons.has(key) || State.autoHiddenButtons.has(key)
}

function syncRelaySwitchButtons(switchId) {
    const data = switches[switchId]
    if (!data) return
    for (let i = 1; i <= data.buttonCount; i++) {
        const buttonId = String.fromCharCode(96 + i)
        const key = `${switchId}-${buttonId}`
        const connected = (connections[switchId]?.[buttonId]?.length || 0) > 0
        if (relays[switchId] && !connected && !State.revealedAutoButtons.has(key)) {
            State.autoHiddenButtons.add(key)
        } else {
            State.autoHiddenButtons.delete(key)
        }
        const el = document.getElementById(`switch-${switchId}-btn-${buttonId}`)
        if (el) el.style.display = isButtonHidden(switchId, buttonId) ? 'none' : 'flex'
        ;(connections[switchId]?.[buttonId] || []).forEach(({ connection, relayId }) => {
            connection.setVisible(!isButtonHidden(switchId, buttonId)
                && !hiddenDevices.has(`switch-${switchId}`) && !hiddenDevices.has(`relay-${relayId}`))
        })
    }
    updateShowHiddenButton(switchId)
    jsPlumbInstance?.revalidate(data.element)
}

function hideButton(switchId, buttonId) {
    const key = `${switchId}-${buttonId}`
    hiddenButtons.add(key)
    State.revealedAutoButtons.delete(key)

    const buttonElement = document.getElementById(`switch-${switchId}-btn-${buttonId}`)
    if (buttonElement) {
        buttonElement.style.display = 'none'
    }

    // Hide connections
    const deviceConnections = connectionLookupMap[`switch-${switchId}`] || []
    deviceConnections.forEach(conn => {
        const sourceId = conn.sourceId.replace(`switch-${switchId}-btn-`, '')
        if (sourceId === buttonId) {
            conn.setVisible(false)
        }
    })

    updateShowHiddenButton(switchId)
    saveHiddenButtons()

    // Repaint jsPlumb
    if (jsPlumbInstance) {
        jsPlumbInstance.repaintEverything()
    }
}

function showButton(switchId, buttonId) {
    const key = `${switchId}-${buttonId}`
    hiddenButtons.delete(key)
    State.autoHiddenButtons.delete(key)
    State.revealedAutoButtons.add(key)

    const buttonElement = document.getElementById(`switch-${switchId}-btn-${buttonId}`)
    if (buttonElement) {
        buttonElement.style.display = 'flex'
        buttonElement.style.pointerEvents = 'auto'
    }

    // Show connections
    const deviceConnections = connectionLookupMap[`switch-${switchId}`] || []
    deviceConnections.forEach(conn => {
        const sourceId = conn.sourceId.replace(`switch-${switchId}-btn-`, '')
        if (sourceId === buttonId) {
            conn.setVisible(true)
        }
    })

    updateShowHiddenButton(switchId)
    saveHiddenButtons()

    // Repaint jsPlumb
    if (jsPlumbInstance) {
        jsPlumbInstance.repaintEverything()
    }
}

function toggleShowHiddenButtons(switchId) {
    const container = document.getElementById(`switch-${switchId}-hidden-container`)
    const button = document.getElementById(`switch-${switchId}-show-hidden-btn`)

    if (!container || !button) return

    const isExpanded = container.style.display === 'block'

    if (isExpanded) {
        container.style.display = 'none'
        button.textContent = '▼ Show Hidden Buttons'
    } else {
        container.style.display = 'block'
        button.textContent = '▲ Hide Hidden Buttons'
    }
}

function updateShowHiddenButton(switchId) {
    const switchData = switches[switchId]
    if (!switchData) return

    const buttonCount = switchData.buttonCount
    let hasHiddenButtons = false
    let hiddenButtonsHTML = ''

    for (let i = 1; i <= buttonCount; i++) {
        const buttonId = String.fromCharCode(96 + i)
        if (isButtonHidden(switchId, buttonId)) {
            hasHiddenButtons = true
            hiddenButtonsHTML += `
                <div class="hidden-button-item" style="display: flex; align-items: center; padding: 0.5rem; margin: 0.25rem 0; background: rgba(100, 116, 139, 0.1); border-radius: 6px;">
                    <span style="flex: 1; font-size: 0.9rem; color: #94a3b8;">Button ${i}</span>
                    <button onclick="event.stopPropagation(); showButton(${switchId}, '${buttonId}')"
                            title="Show Button"
                            style="background: linear-gradient(135deg, #10b981 0%, #059669 100%); border: none; color: white; font-weight: bold; font-size: 11px; padding: 4px 12px; border-radius: 4px; cursor: pointer; transition: transform 0.2s;"
                            onmouseover="this.style.transform='scale(1.05)'"
                            onmouseout="this.style.transform='scale(1)'">Show</button>
                </div>
            `
        }
    }

    const showHiddenBtn = document.getElementById(`switch-${switchId}-show-hidden-btn`)
    if (showHiddenBtn) {
        showHiddenBtn.style.display = hasHiddenButtons ? 'block' : 'none'
    }

    // Update the hidden buttons container with new content
    const hiddenContainer = document.getElementById(`switch-${switchId}-hidden-container`)
    if (hiddenContainer) {
        hiddenContainer.innerHTML = hiddenButtonsHTML
    }
}

// Button types management
function saveButtonTypes() {
    console.log('Sending button types to backend')
    sendButtonTypesToWebSocket()
}

function getButtonType(switchId, buttonId) {
    return buttonTypes[switchId]?.[buttonId] ?? 0 // default to momentary
}

function setButtonType(switchId, buttonId, type) {
    if (!buttonTypes[switchId]) {
        buttonTypes[switchId] = {}
    }
    buttonTypes[switchId][buttonId] = type
    updateButtonTypeUI(switchId, buttonId, type)
    saveButtonTypes()
}

function toggleButtonType(switchId, buttonId) {
    if (switchId in State.presenceSensors) return // inputs have fixed routing types
    const currentType = getButtonType(switchId, buttonId)
    const newType = currentType === 1 ? 0 : 1
    setButtonType(switchId, buttonId, newType)
}

function updateButtonTypeUI(switchId, buttonId, type) {
    const button = document.getElementById(`switch-${switchId}-btn-${buttonId}-type`)
    if (!button) return

    if (type === 0) {
        button.textContent = 'M'
        button.title = 'Momentary - Click to change to Toggle'
        button.style.background = 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)'
    } else {
        button.textContent = 'T'
        button.title = 'Toggle - Click to change to Momentary'
        button.style.background = 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)'
    }
}

function sendButtonTypesToWebSocket() {
    if (!wsManager.isConnected()) {
        console.warn('WebSocket not connected, cannot send button types')
        return
    }

    // Build the data structure: { switchId: { buttonId: type, ... }, ... }
    const switchButtonTypes = {}

    for (let switchId in switches) {
        const buttonCount = switches[switchId].buttonCount
        switchButtonTypes[switchId] = {}

        for (let i = 1; i <= buttonCount; i++) {
            const buttonId = String.fromCharCode(96 + i)
            const type = getButtonType(switchId, buttonId)
            switchButtonTypes[switchId][buttonId] = type
        }
    }

    const msg = JSON.stringify({
        type: 'button_types',
        data: switchButtonTypes
    })

    console.log('Sending button types:', msg)
    wsManager.send(msg)
}

function hideDevice(deviceId, deviceType) {
    hiddenDevices.add(`${deviceType}-${deviceId}`)
    syncHiddenDevicesStorage()

    const element = document.getElementById(`${deviceType}-${deviceId}`)
    if (element) {
        element.style.display = 'none'
    }

    // Hide connections
    const deviceConnections = connectionLookupMap[`${deviceType}-${deviceId}`] || []
    deviceConnections.forEach(conn => {
        conn.setVisible(false)
    })

    // Repaint to remove endpoint dots immediately
    if (jsPlumbInstance) {
        jsPlumbInstance.repaintEverything()
    }
}

function showAllHiddenDevices() {
    hiddenDevices.forEach(deviceKey => {
        const element = document.getElementById(deviceKey)
        if (element) {
            element.style.display = 'block'
        }

        // Show connections
        const deviceConnections = connectionLookupMap[deviceKey] || []
        deviceConnections.forEach(conn => {
            conn.setVisible(true)
        })
    })

    hiddenDevices.clear()
    syncHiddenDevicesStorage()

    // Repaint to fix connection line positions immediately
    if (jsPlumbInstance) {
        jsPlumbInstance.repaintEverything()
    }
}

function showColorPicker(switchId) {
    const colors = [
        '#6366f1', // Default blue
        '#ef4444', // Red
        '#f59e0b', // Orange
        '#10b981', // Green
        '#8b5cf6', // Purple
        '#ec4899', // Pink
        '#06b6d4', // Cyan
        '#f97316', // Orange-red
        '#84cc16', // Lime
        '#a855f7', // Violet
        '#14b8a6', // Teal
        '#f43f5e', // Rose
        '#facc15', // Yellow
        '#fb923c', // Light orange
        '#4ade80', // Light green
        '#2dd4bf', // Light teal
        '#c084fc', // Light purple
        '#f472b6', // Light pink
        '#fb7185', // Watermelon
        '#fbbf24', // Amber
        '#22d3ee', // Sky blue
        '#a3e635', // Lime green
        '#fca5a5', // Coral
        '#d8b4fe'  // Lavender
    ]

    const colorButtons = colors.map(color =>
        `<button class="color-choice" style="background: ${color}; width: 48px; height: 48px; border: 2px solid #334155; border-radius: 8px; cursor: pointer; margin: 4px; transition: transform 0.2s;" onclick="setDeviceColor(${switchId}, '${color}')" onmouseover="this.style.transform='scale(1.15)'" onmouseout="this.style.transform='scale(1)'"></button>`
    ).join('')

    const modal = document.createElement('div')
    modal.id = 'colorPickerModal'
    modal.className = 'modal active'
    modal.innerHTML = `
        <div class="modal-content">
            <div class="modal-header">Choose Switch Color</div>
            <div style="display: flex; flex-wrap: wrap; justify-content: center; padding: 1rem;">
                ${colorButtons}
            </div>
            <div class="modal-buttons">
                <button class="modal-btn cancel" onclick="closeColorPicker()">Cancel</button>
            </div>
        </div>
    `
    document.body.appendChild(modal)
}

function closeColorPicker() {
    const modal = document.getElementById('colorPickerModal')
    if (modal) modal.remove()
}

function setDeviceColor(switchId, color) {
    switches[switchId].color = color

    // Update switch visual
    const switchElement = document.getElementById(`switch-${switchId}`)
    if (switchElement) {
        switchElement.style.borderLeftColor = color

        // Update all buttons in the switch
        const buttons = switchElement.querySelectorAll('.button-item')
        buttons.forEach(btn => {
            btn.style.background = `linear-gradient(135deg, ${color}33 0%, ${color}55 100%)`
            btn.style.borderColor = `${color}66`
        })
    }

    // Update connection colors
    const deviceId = `switch-${switchId}`
    const deviceConnections = connectionLookupMap[deviceId] || []

    deviceConnections.forEach(conn => {
        conn.setPaintStyle({ stroke: color, strokeWidth: 3 })
    })

    refreshHighlights()
    saveDeviceColors()
    closeColorPicker()
}

function applyDeviceColor(switchId) {
    if (!switches[switchId] || !switches[switchId].color) return

    const color = switches[switchId].color

    const switchElement = document.getElementById(`switch-${switchId}`)
    if (!switchElement) return

    switchElement.style.borderLeftColor = color

    const buttons = switchElement.querySelectorAll('.button-item')
    buttons.forEach(btn => {
        btn.style.background = `linear-gradient(135deg, ${color}33 0%, ${color}55 100%)`
        btn.style.borderColor = `${color}66`
    })

    // Update connection colors
    setTimeout(() => {
        const deviceId = `switch-${switchId}`
        const deviceConnections = connectionLookupMap[deviceId] || []

        deviceConnections.forEach(conn => {
            conn.setPaintStyle({ stroke: color, strokeWidth: 3 })
        })
        refreshHighlights()
    }, 150)
}

async function fetchAPI(endpoint) {
    try {
        const url = `${API_BASE_URL}${endpoint}`
        console.log('Fetching:', url)

        const response = await apiFetch(url)
        const text = await response.text()
        console.log('Response text:', text.substring(0, 200))

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`)
        }

        try {
            return JSON.parse(text)
        } catch (e) {
            console.error('JSON parse error:', e)
            throw new Error(`Invalid JSON response`)
        }
    } catch (error) {
        console.error('Fetch error:', error)
        console.log('Using demo data instead')
        return null
    }
}

async function postForm(endpoint, data, sendUpdate = true) {
    try {
        const formData = new FormData()
        Object.keys(data).forEach(key => {
            formData.append(key, data[key])
        })

        const url = `${API_BASE_URL}${endpoint}`
        console.log('Posting to:', url, data)

        const response = await apiFetch(url, {
            method: 'POST',
            body: formData
        })

        const text = await response.text()
        console.log('Post response:', text.substring(0, 200))

        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`)
        } else if (sendUpdate) {
            wsManager.send(JSON.stringify({ "type": "update" }))
        }

        try {
            return JSON.parse(text)
        } catch (e) {
            console.log('Non-JSON response (might be OK):', text)
            return { success: true, message: text }
        }
    } catch (error) {
        console.error('Post error:', error)
        alert('Error posting data to server: ' + error.message)
        return null
    }
}

function connectionDetails(connection) {
    const source = connection.sourceId.match(/^switch-(\d+)-btn-(\w+)$/)
    const target = connection.targetId.match(/^relay-(\d+)-output-(\w+)$/)
    if (!source || !target) return null
    return { switch_id: Number(source[1]), button_id: source[2],
        relay_id: Number(target[1]), output_id: target[2] }
}

const HIGHLIGHT_STYLE = { stroke: '#ef4444', strokeWidth: 5 }
const NEW_CONNECTION_STYLE = { stroke: '#22c55e', strokeWidth: 5 }

// Keep a connection fully visible above the dimmed ones, in the "new" colour.
function markNewConnection(conn) {
    conn.setPaintStyle(NEW_CONNECTION_STYLE)
    if (conn.addClass) conn.addClass('highlighted new-connection')
    conn.canvas?.classList.add('highlighted', 'new-connection')
    if (conn.canvas) conn.canvas.style.opacity = '1'
    conn.endpoints?.forEach(ep => ep.canvas?.classList.add('highlighted'))
}

function refreshHighlights() {
    if (highlightedDevice) highlightDevice(highlightedDevice)
}

async function removeConnection(connection, sendUpdate = true) {
    const details = connectionDetails(connection)
    if (!details) return false
    const key = `${connection.sourceId}:${connection.targetId}`
    if (State.pendingConnectionRemovals.has(key)) return State.pendingConnectionRemovals.get(key)

    const removal = (async () => {
        const result = await postForm('/lights/remove_connection', details, false)
        if (!result) return false

        const { switch_id: switchId, button_id: buttonId, relay_id: relayId, output_id: outputId } = details
        // A configuration refresh may have replaced the connection while the request was pending.
        const targets = connections[switchId]?.[buttonId] || []
        const removed = targets.filter(target => target.relayId === relayId && target.outputId === outputId)
        if (connections[switchId]?.[buttonId]) {
            connections[switchId][buttonId] = targets.filter(target => !removed.includes(target))
        }
        const removedConnections = new Set([connection, ...removed.map(target => target.connection)])
        const liveConnections = new Set(jsPlumbInstance.getAllConnections())
        removedConnections.forEach(conn => {
            if (liveConnections.has(conn)) jsPlumbInstance.deleteConnection(conn)
        })
        for (const deviceId of [`switch-${switchId}`, `relay-${relayId}`]) {
            connectionLookupMap[deviceId] = (connectionLookupMap[deviceId] || [])
                .filter(conn => !removedConnections.has(conn))
        }
        syncRelaySwitchButtons(switchId)
        refreshHighlights()
        if (sendUpdate) wsManager.send(JSON.stringify({ type: 'update' }))
        return true
    })()
    State.pendingConnectionRemovals.set(key, removal)
    try {
        return await removal
    } finally {
        State.pendingConnectionRemovals.delete(key)
    }
}

async function removeAllDeviceConnections(deviceId) {
    const device = document.getElementById(deviceId)
    if (!device || isLoadingConnections) return
    // Use the saved routes, including connections hidden with devices or buttons.
    const routes = []
    for (const [switchId, buttons] of Object.entries(connections)) {
        for (const targets of Object.values(buttons)) {
            for (const target of targets) {
                if (deviceId === `switch-${switchId}` || deviceId === `relay-${target.relayId}`) {
                    routes.push(target.connection)
                }
            }
        }
    }
    if (!routes.length) {
        showToast('This device has no connections')
        return
    }
    if (appSettings.confirmBeforeDelete && !confirm(`Remove all ${routes.length} connections from this device?`)) return

    const button = device.querySelector('.disconnect-btn')
    if (button?.disabled) return
    if (button) button.disabled = true
    try {
        const results = await Promise.all(routes.map(conn => removeConnection(conn, false)))
        const removed = results.filter(Boolean).length
        if (removed) wsManager.send(JSON.stringify({ type: 'update' }))
        showToast(removed === routes.length ? 'All device connections removed'
            : `Removed ${removed} of ${routes.length} connections. Please retry.`, removed !== routes.length)
    } finally {
        if (button) button.disabled = false
    }
}

function bindJsPlumbEvents() {
    // Refreshes must replace every handler, including double-click deletion.
    for (const event of ['connection', 'connectionDrag', 'connectionDetached', 'click', 'dblclick']) {
        jsPlumbInstance.unbind(event)
    }

    // While a device is selected, the line being drawn must not be dimmed with the rest.
    jsPlumbInstance.bind('connectionDrag', function (connection) {
        if (highlightedDevice) markNewConnection(connection)
    })

    jsPlumbInstance.bind('connection', async function (info, originalEvent) {
        addConnectionHoverEffect(info.connection)
        if (!originalEvent || isLoadingConnections) return
        const details = connectionDetails(info.connection)
        if (!details) return
        if (highlightedDevice) State.newConnections.add(info.connection)
        refreshHighlights()
        const version = State.configurationVersion
        const result = await postForm('/lights/add_connection', details, false)
        if (result) {
            if (version === State.configurationVersion) {
                const { switch_id: switchId, button_id: buttonId, relay_id: relayId, output_id: outputId } = details
                if (!connections[switchId]) connections[switchId] = {}
                if (!connections[switchId][buttonId]) connections[switchId][buttonId] = []
                connections[switchId][buttonId].push({ relayId, outputId, connection: info.connection })
                for (const id of [`switch-${switchId}`, `relay-${relayId}`]) {
                    if (!connectionLookupMap[id]) connectionLookupMap[id] = []
                    connectionLookupMap[id].push(info.connection)
                }
                State.revealedAutoButtons.delete(`${switchId}-${buttonId}`)
                syncRelaySwitchButtons(switchId)
                refreshHighlights()
            }
            wsManager.send(JSON.stringify({ type: 'update' }))
        } else {
            State.newConnections.delete(info.connection)
            jsPlumbInstance.deleteConnection(info.connection)
            refreshHighlights()
        }
    })

    jsPlumbInstance.bind('connectionDetached', async function (info, originalEvent) {
        if (!originalEvent || isLoadingConnections) return
        if (!await removeConnection(info.connection)) loadConfiguration()
    })

    jsPlumbInstance.bind('dblclick', function (connection, event) {
        event.preventDefault()
        event.stopPropagation?.()
        return removeConnection(connection)
    })
}

function highlightDevice(deviceId) {
    // Re-highlighting the same device (after an edit) keeps its newly drawn lines.
    clearHighlights(deviceId === highlightedDevice)

    const element = document.getElementById(deviceId)
    if (!element) return

    element.classList.add('highlighted')
    // Reinforce root highlight if this is the root device
    if (root_id && (deviceId === `switch-${root_id}` || deviceId === `relay-${root_id}`)) {
        element.classList.add('root')
    }
    highlightedDevice = deviceId
    document.getElementById('canvas').classList.add('has-highlighted-device')

    // Dim all other devices
    document.querySelectorAll('.device-box').forEach(el => {
        if (el.id !== deviceId) {
            el.style.opacity = '0.3'
        } else {
            el.style.setProperty('opacity', '1', 'important')
        }
    })

    // Only live connections touching this exact card belong to the selection.
    // Cached entries can refer to detached connections or a previous canvas.
    const deviceConnections = jsPlumbInstance.getAllConnections().filter(conn => {
        const source = conn.source?.closest('.device-box')
        const target = conn.target?.closest('.device-box')
        return (source === element || target === element)
            && source?.isConnected && target?.isConnected
    })

    // Dim all connections first
    const allConnections = jsPlumbInstance.getAllConnections()
    allConnections.forEach(conn => {
        if (!conn.canvas) return
        conn.canvas.style.opacity = '0.2'
        conn.canvas.classList.remove('highlighted')
        // Remove highlighted class from endpoints
        if (conn.endpoints) {
            conn.endpoints.forEach(ep => {
                if (ep.canvas) ep.canvas.classList.remove('highlighted')
            })
        }
    })

    deviceConnections.forEach(conn => {
        conn.setPaintStyle(HIGHLIGHT_STYLE)
        conn.canvas.style.opacity = '1'
        conn.canvas.classList.add('highlighted')

        // Add highlighted class to endpoints
        if (conn.endpoints) {
            conn.endpoints.forEach(ep => {
                if (ep.canvas) ep.canvas.classList.add('highlighted')
            })
        }

        // Highlight the other end: traverse DOM to find the device-box ancestor
        [conn.source, conn.target].forEach(endpointEl => {
            if (!endpointEl) return
            const box = endpointEl.closest ? endpointEl.closest('.device-box') : null
            if (box && box.id !== deviceId) {
                box.classList.add('highlighted')
                box.style.opacity = '1'
            }
        })
    })

    const live = new Set(allConnections)
    State.newConnections.forEach(conn => {
        if (live.has(conn)) markNewConnection(conn)
        else State.newConnections.delete(conn)
    })
}

function clearHighlights(keepNewConnections = false) {
    if (!keepNewConnections) State.newConnections.clear()
    document.querySelectorAll('.device-box.highlighted').forEach(el => {
        el.classList.remove('highlighted')
    })

    // Restore full opacity to all devices by removing inline style
    document.querySelectorAll('.device-box').forEach(el => {
        el.style.removeProperty('opacity')
    })

    highlightedDevice = null
    document.getElementById('canvas').classList.remove('has-highlighted-device')
    if (!jsPlumbInstance) return

    const allConnections = jsPlumbInstance.getAllConnections()
    allConnections.forEach(conn => {
        // Get the source switch ID to check for custom color
        const sourceId = conn.sourceId
        const switchMatch = sourceId.match(/switch-(\d+)-btn/)

        let color = '#6366f1' // default blue
        if (switchMatch) {
            const switchId = parseInt(switchMatch[1])
            if (switches[switchId] && switches[switchId].color) {
                color = switches[switchId].color
            }
        }

        conn.setPaintStyle({ stroke: color, strokeWidth: 3 })
        if (conn.removeClass) conn.removeClass('new-connection')
        if (!conn.canvas) return
        conn.canvas.style.opacity = '1'
        conn.canvas.classList.remove('highlighted', 'new-connection')

        // Remove highlighted class from endpoints
        if (conn.endpoints) {
            conn.endpoints.forEach(ep => {
                if (ep.canvas) ep.canvas.classList.remove('highlighted')
            })
        }
    })

}

function highlightButton(switchId, buttonId) {
    const buttonElement = document.getElementById(`switch-${switchId}-btn-${buttonId}`)
    if (!buttonElement) {
        console.warn(`Button not found: switch-${switchId}-btn-${buttonId}`)
        return
    }

    const key = `${switchId}-${buttonId}`
    if (State.buttonHighlightTimers.has(key)) clearTimeout(State.buttonHighlightTimers.get(key))
    // Opacity of an overlay can fade reliably; solid-color -> gradient
    // background transitions are discrete and could hide the flash entirely.
    buttonElement.classList.remove('button-activity')
    void buttonElement.offsetHeight
    buttonElement.classList.add('button-activity')
    State.buttonHighlightTimers.set(key,
        setTimeout(() => clearButtonHighlight(switchId, buttonId), 5000))

    console.log('Highlighted button:', switchId, buttonId)
}

function highlightRoot() {
    if (!root_id) return

    const rootElement = document.getElementById(`relay-${root_id}`) || document.getElementById(`switch-${root_id}`)
    if (rootElement) {
        rootElement.classList.add('root')
    }
}

function clearRootHighlight() {
    document.querySelectorAll('.device-box.root').forEach(el => {
        el.classList.remove('root')
    })
}

// Switches confirm gateway changes in their periodic status report (every 15 s);
// a missing remote_key makes the switch ignore an enable request entirely.
const GATEWAY_CONFIRM_TIMEOUT_MS = 45000
const DEVICE_ROLES_STORAGE_KEY = 'rcm_device_roles'

// Remember reported device types so cards get their final width on first render,
// before the first status message arrives.
function loadCachedDeviceRoles() {
    try {
        return JSON.parse(localStorage.getItem(DEVICE_ROLES_STORAGE_KEY)) || {}
    } catch {
        return {}
    }
}

function cacheDeviceRoles(roles) {
    const types = Object.fromEntries(Object.entries(roles).map(([id, role]) => [id, { type: role.type }]))
    localStorage.setItem(DEVICE_ROLES_STORAGE_KEY, JSON.stringify(types))
}

function switchDisplayName(id) {
    return switches[id]?.name || `switch ${id}`
}

function resolveGatewayPending() {
    State.gatewayPending.forEach((pending, id) => {
        if ((State.deviceRoles[id]?.gateway === true) !== pending.enabled) return
        clearTimeout(pending.timer)
        State.gatewayPending.delete(id)
        showToast(`Gateway ${pending.enabled ? 'enabled' : 'disabled'} on ${switchDisplayName(id)}`)
    })
}

function clearGatewayPending() {
    State.gatewayPending.forEach(pending => clearTimeout(pending.timer))
    State.gatewayPending.clear()
    updateGatewayControls()
}

function updateGatewayControls() {
    document.querySelectorAll('[data-gateway-switch]').forEach(button => {
        const id = button.dataset.gatewaySwitch
        const role = State.deviceRoles[id] || {}
        const online = online_switches.has(Number(id))
        const pending = State.gatewayPending.get(id)
        // Normal switch hardware only; kept visible (disabled) while the switch is offline.
        button.hidden = role.type !== 'switch'
        button.closest('.switch-box')?.classList.toggle('gateway-capable', role.type === 'switch')
        button.disabled = !online || Boolean(pending)
        button.classList.toggle('pending', Boolean(pending))
        button.setAttribute('aria-busy', String(Boolean(pending)))
        button.textContent = pending
            ? (pending.enabled ? '📡 Enabling…' : '📡 Disabling…')
            : role.gateway ? '📡 Gateway: on' : '📡 Gateway: off'
        button.setAttribute('aria-pressed', String(role.gateway === true))
        button.title = pending
            ? 'Waiting for the switch to confirm in its next status report…'
            : !online
                ? 'Gateway mode can be changed while the switch is online'
                : role.gateway
                    ? `ESP-NOW gateway ${role.gateway_mac}, channel ${role.channel}. Click to disable.`
                    : 'Enable ESP-NOW gateway (requires remote_key provisioning)'
    })
    document.querySelectorAll('[data-remote-switch]').forEach(label => {
        const remote = State.deviceRoles[label.dataset.remoteSwitch]?.type === 'remote'
        label.hidden = !remote
        label.closest('.switch-box')?.classList.toggle('remote-switch', remote)
    })
}

function toggleGateway(deviceId) {
    const id = String(deviceId)
    if (!wsManager.isConnected() || State.gatewayPending.has(id)) return
    const role = State.deviceRoles[id] || {}
    if (role.type !== 'switch') return
    const enabled = !role.gateway
    if (!wsManager.send(JSON.stringify({ type: 'gateway_mode', device_id: deviceId, enabled }))) {
        showToast('Not connected to the server', true)
        return
    }
    State.gatewayPending.set(id, {
        enabled,
        timer: setTimeout(() => {
            State.gatewayPending.delete(id)
            updateGatewayControls()
            showToast(`${switchDisplayName(id)} did not confirm gateway ${enabled ? 'enable' : 'disable'}`
                + (enabled ? '. Check that its remote_key is provisioned.' : '.'), true)
        }, GATEWAY_CONFIRM_TIMEOUT_MS)
    })
    updateGatewayControls()
}

function updateDevice(deviceId, deviceType) {
    if (!wsManager.isConnected()) {
        alert('Not connected to server')
        return
    }

    const msg = JSON.stringify({
        type: 'update_device',
        device_id: deviceId,
        device_type: deviceType
    })

    console.log('Sending update request:', msg)
    wsManager.send(msg)
}

function updateAllRelays() {
    if (!wsManager.isConnected()) {
        alert('Not connected to server')
        return
    }

    const msg = JSON.stringify({ type: 'update_all_relays' })
    console.log('Updating all relays')
    wsManager.send(msg)
}

function updateAllSwitches() {
    if (!wsManager.isConnected()) {
        alert('Not connected to server')
        return
    }

    const msg = JSON.stringify({ type: 'update_all_switches' })
    console.log('Updating all switches')
    wsManager.send(msg)
}

function clearButtonHighlight(switchId, buttonId) {
    const key = `${switchId}-${buttonId}`
    if (State.buttonHighlightTimers.has(key)) clearTimeout(State.buttonHighlightTimers.get(key))
    State.buttonHighlightTimers.delete(key)
    const buttonElement = document.getElementById(`switch-${switchId}-btn-${buttonId}`)
    if (!buttonElement) {
        console.warn(`Button not found: switch-${switchId}-btn-${buttonId}`)
        return
    }

    buttonElement.classList.remove('button-activity')
    console.log('Cleared button highlight:', switchId, buttonId)
}

// Helper function to add hover effect to a connection
function addConnectionHoverEffect(conn) {
    if (conn._hoverEffectBound) return
    // Store original paint style
    if (!conn._originalPaintStyle) {
        conn._originalPaintStyle = conn.getPaintStyle()
    }

    // Get the connection canvas element
    const canvas = conn.canvas
    if (!canvas) return
    conn._hoverEffectBound = true

    // Add hover effect using native DOM events
    canvas.addEventListener('mouseenter', function () {
        // When device is highlighted, only allow hover on highlighted connections
        if (highlightedDevice) {
            // Check if this connection is highlighted
            if (!canvas.classList.contains('highlighted')) {
                return
            }
            // If highlighted, make it even brighter
            conn.setPaintStyle(canvas.classList.contains('new-connection')
                ? { stroke: '#4ade80', strokeWidth: 6 } : { stroke: '#ff6b6b', strokeWidth: 6 })
            canvas.style.cursor = 'pointer'
            return
        }

        const currentStyle = conn.getPaintStyle()
        const currentColor = currentStyle.stroke

        // Brighten the current color for hover
        let hoverColor = currentColor
        if (currentColor.startsWith('#')) {
            // Convert hex to rgb, brighten, and use
            const r = parseInt(currentColor.slice(1, 3), 16)
            const g = parseInt(currentColor.slice(3, 5), 16)
            const b = parseInt(currentColor.slice(5, 7), 16)

            // Brighten by adding to each channel (max 255)
            const brighten = 60
            const hr = Math.min(255, r + brighten)
            const hg = Math.min(255, g + brighten)
            const hb = Math.min(255, b + brighten)

            hoverColor = `rgb(${hr}, ${hg}, ${hb})`
        }

        conn.setPaintStyle({ stroke: hoverColor, strokeWidth: 5 })
        canvas.style.cursor = 'pointer'
    })

    canvas.addEventListener('mouseleave', function () {
        // When device is highlighted, restore highlighted style
        if (highlightedDevice && canvas.classList.contains('highlighted')) {
            conn.setPaintStyle(canvas.classList.contains('new-connection') ? NEW_CONNECTION_STYLE : HIGHLIGHT_STYLE)
            canvas.style.cursor = 'default'
            return
        }

        // Don't change style if device is highlighted but this connection is not
        if (highlightedDevice) {
            return
        }

        // Restore original style
        if (conn._originalPaintStyle) {
            conn.setPaintStyle(conn._originalPaintStyle)
        }
        canvas.style.cursor = 'default'
    })
}

function initJsPlumb() {
    jsPlumb.ready(function () {
        applySettingsToUI()

        jsPlumbInstance = jsPlumb.getInstance({
            Container: "canvas",
            Connector: ["Bezier", { curviness: 50 }],
            PaintStyle: {
                stroke: '#6366f1',
                strokeWidth: 3
            },
            Endpoint: ["Dot", { radius: 8 }],
            EndpointStyle: {
                fill: '#6366f1',
                stroke: '#4f46e5',
                strokeWidth: 2
            },
            EndpointHoverStyle: {
                fill: '#818cf8'
            },
            DragOptions: { cursor: 'move', zIndex: 2000 }
        })

        bindJsPlumbEvents()
        initPanning()

        const canvas = document.getElementById('canvas')

        // Clear highlights on click (desktop)
        canvas.addEventListener('click', function (e) {
            // Clear highlights only if clicking on empty canvas (not on device box or connection line)
            const isDeviceBox = e.target.closest('.device-box')
            const isConnectionLine = e.target.tagName === 'svg' || e.target.tagName === 'path' || e.target.classList.contains('jtk-connector') || e.target.classList.contains('jtk-endpoint')

            if (!isDeviceBox && !isConnectionLine && !isDragClick(e)) {
                clearHighlights()
            }
        })

        // Clear highlights on tap (touch screens)
        let canvasTouchStart = null
        canvas.addEventListener('touchstart', function (e) {
            if (e.touches.length === 1) {
                canvasTouchStart = {
                    x: e.touches[0].clientX,
                    y: e.touches[0].clientY,
                    time: Date.now()
                }
            }
        })

        canvas.addEventListener('touchend', function (e) {
            if (canvasTouchStart && e.changedTouches.length > 0) {
                const touch = e.changedTouches[0]
                const dx = Math.abs(touch.clientX - canvasTouchStart.x)
                const dy = Math.abs(touch.clientY - canvasTouchStart.y)
                const duration = Date.now() - canvasTouchStart.time

                // Only clear if it was a tap (not a pan/swipe) and not on a device or connection line
                const target = document.elementFromPoint(touch.clientX, touch.clientY)
                const isDeviceBox = target && target.closest('.device-box')
                const isConnectionLine = target && (target.tagName === 'svg' || target.tagName === 'path' || target.classList.contains('jtk-connector') || target.classList.contains('jtk-endpoint'))

                if (dx < 10 && dy < 10 && duration < 200 && !isDeviceBox && !isConnectionLine) {
                    clearHighlights()
                }
            }
            canvasTouchStart = null
        })

        loadConfiguration()
    })
}

async function loadConfiguration() {
    const version = ++State.configurationVersion
    showLoading()
    isLoadingConnections = true

    // Suspend drawing for better performance
    if (jsPlumbInstance) {
        jsPlumbInstance.batch(() => {
            jsPlumbInstance.deleteEveryConnection()
            jsPlumbInstance.deleteEveryEndpoint()
        })
    }

    // Clear canvas
    const canvas = cachedElements.canvas || document.getElementById('canvas')
    hideZoomLineLayers()
    canvas.innerHTML = ''
    if (!cachedElements.canvas) cachedElements.canvas = canvas

    switches = {}
    relays = {}
    connections = {}
    connectionLookupMap = {}
    cachedElements = { canvas, zoomLevel: cachedElements.zoomLevel }
    hiddenDevices = appSettings.persistHiddenDevicesOnReload ? loadHiddenDevices() : new Set()
    if (!appSettings.persistHiddenDevicesOnReload) {
        localStorage.removeItem('rcm_hidden_devices')
    }
    buttonTypes = {}
    hiddenButtons = loadHiddenButtons()
    State.autoHiddenButtons.clear()
    State.revealedAutoButtons.clear()
    State.newConnections.clear()
    updateArrangementButton()

    try {
        const [relaysData, outputsData, switchesData, connectionsData, buttonTypesData, blindPairsData, zigbeeDevices, presenceSensors, presenceSchedules] = await Promise.all([
            fetchAPI('/lights/get_relays'),
            fetchAPI('/lights/get_outputs'),
            fetchAPI('/lights/get_switches'),
            fetchAPI('/lights/get_connections'),
            fetchAPI('/lights/get_all_buttons'),
            fetchAPI('/lights/get_blind_pairs'),
            fetchAPI('/lights/get_zigbee_devices'),
            fetchAPI('/lights/get_presence_sensors'),
            fetchAPI('/lights/get_presence_schedules')
        ])
        if (version !== State.configurationVersion) return
        State.zigbeeDevices = zigbeeDevices || {}
        State.presenceSensors = presenceSensors || {}
        State.presenceSchedules = presenceSchedules?.schedules || {}
        State.presenceToday = {
            zone: presenceSchedules?.zone || '',
            sunrise: presenceSchedules?.sunrise ?? null,
            sunset: presenceSchedules?.sunset ?? null,
            ipPlace: presenceSchedules?.ip_place ?? null
        }

        const relays_config = relaysData || getDemoRelays()
        const outputs_config = outputsData || getDemoOutputs()
        const switches_config = switchesData || getDemoSwitches()
        const connections_config = connectionsData || getDemoConnections()

        // Load button types
        if (buttonTypesData) {
            buttonTypes = buttonTypesData
            console.log('Loaded button types from API:', buttonTypes)
        }

        // Load blind pairs
        State.blindPairs = blindPairsData || {}
        State.blindLinkSource = null

        // create relays (centered on canvas by default)
        let relayX = 25000, relayY = 25000
        for (let [relayId, relayData] of Object.entries(relays_config)) {
            const relayName = Array.isArray(relayData) ? relayData[0] : relayData
            const outputsCount = Array.isArray(relayData) ? relayData[1] : 8
            createRelay(parseInt(relayId), relayName, outputs_config[relayId] || {}, relayX, relayY, outputsCount)
            relayY += 770
            if (relayY > 29000) { relayY = 25000; relayX += 350; }
        }

        // create switches (centered on canvas by default)
        let switchX = 23500, switchY = 25000
        for (let [switchId, switchData] of Object.entries(switches_config)) {
            if (!switchData || !Array.isArray(switchData) || switchData.length < 2) {
                console.warn(`Invalid switch data for switch ${switchId}:`, switchData)
                continue
            }
            const [switchName, buttonCount] = switchData
            createSwitch(parseInt(switchId), switchName, buttonCount, switchX, switchY)
            switchY += buttonCount * 72 + 185
            if (switchY > 29000) { switchY = 25000; switchX += 500; }
        }

        // Apply button types UI after switches are created
        for (let switchId in buttonTypes) {
            for (let buttonId in buttonTypes[switchId]) {
                const type = buttonTypes[switchId][buttonId]
                updateButtonTypeUI(switchId, buttonId, type)
            }
        }

        // Create connections after elements exist (batched for performance)
        setTimeout(() => {
            if (version !== State.configurationVersion) return
            jsPlumbInstance.batch(() => {
                for (let [switchId, buttons] of Object.entries(connections_config)) {
                    for (let [buttonId, targets] of Object.entries(buttons)) {
                        for (let [relayId, outputId] of targets) {
                            createConnection(parseInt(switchId), buttonId, parseInt(relayId), outputId)
                        }
                    }
                }
            })

            Object.keys(switches).forEach(syncRelaySwitchButtons)
            arrangeDevices(ARRANGEMENT_STYLES.includes(arrangementStyle) ? arrangementStyle : 'columns', {
                preserveSaved: true,
                focus: Object.keys(loadDevicePositions()).length === 0 && !localStorage.getItem('rcm_canvas_view')
            })
            bindJsPlumbEvents()
            refreshHighlights()
            isLoadingConnections = false
            hideLoading()

            // Apply hidden state
            hiddenDevices.forEach(deviceKey => {
                const element = document.getElementById(deviceKey)
                if (element) {
                    element.style.display = 'none'
                }

                const deviceConnections = connectionLookupMap[deviceKey] || []
                deviceConnections.forEach(conn => {
                    conn.setVisible(false)
                })
            })
            // Names and button routes shown in the mesh view.
            window.MeshView?.refresh()
        }, 100)

        wsManager.send(JSON.stringify({ "type": "get_states" }))
    } catch (error) {
        if (version !== State.configurationVersion) return
        console.error('Error loading configuration:', error)
        isLoadingConnections = false
        hideLoading()
        window.MeshView?.refresh() // it waited for this load
    }

    clearRootHighlight()
    highlightRoot()
    updateOnlineStatus()
}

function getDemoRelays() {
    return {
        1: "Światła Przedpokój",
        2: "Rolety Przedpokój",
        3: "Światła Kuchnia"
    }
}

function getDemoOutputs() {
    // Outputs and buttons are addressed by letter ('a' = 1st), as the API returns them.
    return {
        1: { a: "Warsztat 1", b: "Warsztat 2", c: "Kinkiet 1", d: "Kinkiet 2", e: "Przedpokój", f: "Pokój f", g: "Output 7", h: "Output 8" },
        2: { a: "Output 1", b: "Output 2", c: "Output 3", d: "Output 4", e: "Output 5", f: "Output 6", g: "Output 7", h: "Output 8" },
        3: { a: "Spiżarnia", b: "Output 2", c: "Output 3", d: "Output 4", e: "Downlight 1", f: "Downlight 2", g: "Downlight 3", h: "Downlight 4" }
    }
}

// Demo switch IDs differ from relay IDs: a switch sharing a relay's ID is treated
// as that relay's built-in switch and its unconnected buttons are auto-hidden.
function getDemoSwitches() {
    return {
        11: ["Wejście Do Domu", 3],
        12: ["Pokój a", 3],
        13: ["Pokój f", 3],
        14: ["Salon Wejście", 4],
        15: ["Schody Dół", 3],
        16: ["Spiżarnia Drzwi", 1]
    }
}

function getDemoConnections() {
    return {
        11: {
            a: [[1, "e"], [1, "a"]],
            b: [[1, "f"]],
            c: [[1, "g"]]
        },
        12: {
            a: [[1, "g"]],
            b: [[1, "c"]],
            c: [[2, "a"]]
        },
        13: {
            a: [[1, "f"]],
            b: [[2, "b"]]
        },
        14: {
            a: [[3, "e"]],
            b: [[3, "f"]],
            c: [[3, "g"]],
            d: [[3, "h"]]
        },
        16: {
            a: [[3, "a"]]
        }
    }
}

// ========== DEVICE CREATION ==========

let topCardZIndex = 100

// Returns an inline SVG 4-bar signal-strength icon for the given RSSI (dBm)
// Thresholds: >= -55 → 4 bars green, >= -67 → 3 bars lime,
//             >= -78 → 2 bars orange, else → 1 bar red, null → 0 bars gray
function getRssiIcon(rssi) {
    let bars = 0
    let color = '#64748b'
    if (rssi !== null && rssi !== undefined) {
        if (rssi >= -55) { bars = 4; color = '#10b981' } // green
        else if (rssi >= -67) { bars = 3; color = '#84cc16' } // lime
        else if (rssi >= -78) { bars = 2; color = '#f59e0b' } // orange
        else { bars = 1; color = '#ef4444' } // red
    }
    const barHeights = [6, 10, 15, 20]
    const totalH = 22
    const barW = 5
    const gap = 2
    const totalW = 4 * barW + 3 * gap
    let svgBars = ''
    for (let i = 0; i < 4; i++) {
        const h = barHeights[i]
        const x = i * (barW + gap)
        const y = totalH - h
        const fill = i < bars ? color : '#334155'
        svgBars += `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="1.5" fill="${fill}"/>`
    }
    return `<svg width="${totalW}" height="${totalH}" viewBox="0 0 ${totalW} ${totalH}" style="display:inline-block;vertical-align:middle;">${svgBars}</svg>`
}

function createSwitch(switchId, switchName, buttonCount, x, y) {
    const zigbeeDevice = State.zigbeeDevices[switchId]
    if (!Number.isSafeInteger(switchId) || switchId < 1 || !Number.isInteger(buttonCount) || buttonCount < (zigbeeDevice ? 0 : 1) || buttonCount > 24) return
    const savedPos = getSavedPosition(`switch-${switchId}`, x, y)
    const savedColor = getSavedColor(`switch-${switchId}`)

    const switchDiv = document.createElement('div')
    switchDiv.id = `switch-${switchId}`
    switchDiv.className = 'device-box switch-box'
    switchDiv.style.left = `${savedPos.x}px`
    switchDiv.style.top = `${savedPos.y}px`
    switchDiv.style.zIndex = '100'

    if (savedColor) {
        switchDiv.style.borderLeftColor = savedColor
    }

    let buttonsHTML = ''
    let hiddenButtonsHTML = ''
    let hasHiddenButtons = false

    for (let i = 1; i <= buttonCount; i++) {
        const buttonId = String.fromCharCode(96 + i)
        const buttonType = getButtonType(switchId, buttonId)
        const typeLabel = buttonType === 0 ? 'M' : 'T'
        const typeTitle = buttonType === 0 ? 'Momentary - Click to change to Toggle' : 'Toggle - Click to change to Momentary'
        const typeColor = buttonType === 0 ? 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)' : 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)'
        const isHidden = isButtonHidden(switchId, buttonId)
        const displayStyle = isHidden ? 'none' : 'flex'

        if (isHidden) hasHiddenButtons = true

        buttonsHTML += `
                    <div class="button-item" id="switch-${switchId}-btn-${buttonId}" style="display: ${displayStyle};">
                        <button class="button-type-toggle" 
                                id="switch-${switchId}-btn-${buttonId}-type"
                                onclick="event.stopPropagation(); toggleButtonType(${switchId}, '${buttonId}')"
                                title="${typeTitle}"
                                style="background: ${typeColor}; border: none; color: white; font-weight: bold; font-size: 12px; width: 24px; height: 24px; border-radius: 4px; cursor: pointer; margin-right: 8px; flex-shrink: 0; transition: transform 0.2s;"
                                onmouseover="this.style.transform='scale(1.1)'"
                                onmouseout="this.style.transform='scale(1)'">${typeLabel}</button>
                        <span class="button-name" style="flex: 1;">Button ${i}</span>
                        <button class="button-hide-toggle" 
                                onclick="event.stopPropagation(); hideButton(${switchId}, '${buttonId}')"
                                title="Hide Button"
                                style="background: linear-gradient(135deg, #64748b 0%, #475569 100%); border: none; color: white; font-weight: bold; font-size: 10px; width: 20px; height: 20px; border-radius: 4px; cursor: pointer; margin-left: 8px; flex-shrink: 0; transition: transform 0.2s;"
                                onmouseover="this.style.transform='scale(1.1)'"
                                onmouseout="this.style.transform='scale(1)'">👁️</button>
                        <span class="item-icon">🔘</span>
                    </div>
                `

        // Only add to hidden buttons section if actually hidden
        if (isHidden) {
            hiddenButtonsHTML += `
                        <div class="hidden-button-item" style="display: flex; align-items: center; padding: 0.5rem; margin: 0.25rem 0; background: rgba(100, 116, 139, 0.1); border-radius: 6px;">
                            <span style="flex: 1; font-size: 0.9rem; color: #94a3b8;">Button ${i}</span>
                            <button onclick="event.stopPropagation(); showButton(${switchId}, '${buttonId}')"
                                    title="Show Button"
                                    style="background: linear-gradient(135deg, #10b981 0%, #059669 100%); border: none; color: white; font-weight: bold; font-size: 11px; padding: 4px 12px; border-radius: 4px; cursor: pointer; transition: transform 0.2s;"
                                    onmouseover="this.style.transform='scale(1.05)'"
                                    onmouseout="this.style.transform='scale(1)'">Show</button>
                        </div>
                    `
        }
    }

    const isOnline = online_switches.has(switchId)
    const isUpToDate = up_to_date_devices[switchId]
    let statusClass
    if (!isOnline) {
        statusClass = 'status-offline' // red
    } else if (isUpToDate) {
        statusClass = 'status-online' // green
    } else {
        statusClass = 'status-outdated' // orange/yellow
    }
    const statusDot = `<span class="status-indicator ${statusClass}"></span>`

    const rssiSwitch = devices_rssi[switchId]
    const rssiTitleSwitch = rssiSwitch !== undefined ? `RSSI: ${rssiSwitch} dBm` : 'RSSI: N/A'
    const pingSwitch = devices_ping_times[switchId]
    const pingTextSwitch = pingSwitch !== undefined ? `${pingSwitch} ms` : '-'
    const pingTitleSwitch = pingSwitch !== undefined ? `Ping: ${pingSwitch} ms` : 'Ping: N/A'

    switchDiv.innerHTML = `
                <div class="device-header">
                    <div class="device-title-row">
                        ${statusDot}
                        <div class="device-name device-name-switch-${switchId}" title="Rename"></div>
                        <span class="device-metrics">
                            <span class="ping-time ping-time-switch-${switchId}" title="${pingTitleSwitch}">${pingTextSwitch}</span>
                            <span class="signal-icon signal-icon-switch-${switchId}" title="${rssiTitleSwitch}">${getRssiIcon(rssiSwitch)}</span>
                        </span>
                    </div>
                    <div class="device-meta-row">
                        <span class="device-header-identity">
                            <span class="device-id" title="ID ${switchId} (click to copy)" onclick="event.stopPropagation(); copyIdToClipboard(${switchId}, this)">ID: ${switchId}</span>
                            <span class="remote-badge" data-remote-switch="${switchId}" hidden>Remote</span>
                        </span>
                        <button class="card-action gateway-btn" type="button" data-gateway-switch="${switchId}" hidden onclick="event.stopPropagation(); toggleGateway(${switchId})">Gateway</button>
                        <div class="device-header-actions">
                            <button class="card-action color-btn" type="button" onclick="event.stopPropagation(); showColorPicker(${switchId})" title="Change color" aria-label="Change color">🎨</button>
                            <button class="card-action disconnect-btn" type="button" onclick="event.stopPropagation(); removeAllDeviceConnections('switch-${switchId}')" title="Remove all connections" aria-label="Remove all connections">✂</button>
                            <button class="card-action hide-btn" type="button" onclick="event.stopPropagation(); hideDevice(${switchId}, 'switch')" title="Hide device" aria-label="Hide device">👁️</button>
                            <button class="card-action update-btn update-btn-switch" type="button" onclick="event.stopPropagation(); updateDevice(${switchId}, 'switch')" title="Update firmware" aria-label="Update firmware">⟳</button>
                            <button class="card-action delete-btn" type="button" onclick="event.stopPropagation(); deleteSwitch(${switchId})" title="Delete switch" aria-label="Delete switch">✕</button>
                        </div>
                    </div>
                </div>
                ${buttonsHTML}
                <button id="switch-${switchId}-show-hidden-btn" 
                        onclick="event.stopPropagation(); toggleShowHiddenButtons(${switchId})"
                        style="display: ${hasHiddenButtons ? 'block' : 'none'}; width: 100%; padding: 8px; margin-top: 8px; background: linear-gradient(135deg, #475569 0%, #334155 100%); border: none; color: white; font-size: 12px; font-weight: 600; border-radius: 6px; cursor: pointer; transition: all 0.2s;"
                        onmouseover="this.style.background='linear-gradient(135deg, #64748b 0%, #475569 100%)'"
                        onmouseout="this.style.background='linear-gradient(135deg, #475569 0%, #334155 100%)'">▼ Show Hidden Buttons</button>
                <div id="switch-${switchId}-hidden-container" style="display: none; margin-top: 8px; padding: 8px; background: rgba(30, 41, 59, 0.5); border-radius: 6px; position: relative; z-index: 10000;">
                    ${hiddenButtonsHTML}
                </div>
        `

    switchDiv.querySelector('.device-name').textContent = switchName
    document.getElementById('canvas').appendChild(switchDiv)
    updateGatewayControls()

    // Add click and touch handler for device name edit
    const deviceNameElement = switchDiv.querySelector(`.device-name-switch-${switchId}`)
    if (deviceNameElement) {
        addClickAndTouchHandler(deviceNameElement, (e) => {
            e.stopPropagation()
            editDeviceName('switch', switchId)
        })
    }

    let isDragging = false
    let dragStartTime = 0
    let touchStartPos = null

    // Bring device to front on interaction
    function bringToFront() {
        switchDiv.style.zIndex = String(++topCardZIndex)
    }

    switchDiv.addEventListener('mousedown', function () {
        isDragging = false
        dragStartTime = Date.now()
        bringToFront()
    })

    switchDiv.addEventListener('touchstart', function (e) {
        isDragging = false
        dragStartTime = Date.now()
        bringToFront()
        if (e.touches.length === 1) {
            touchStartPos = {
                x: e.touches[0].clientX,
                y: e.touches[0].clientY
            }
        }
    })

    switchDiv.addEventListener('touchend', function (e) {
        // Check if it was a tap (not a drag) and quick
        if (!isDragging && (Date.now() - dragStartTime) < 200) {
            // Verify minimal movement (tap, not swipe)
            if (touchStartPos && e.changedTouches.length > 0) {
                const touch = e.changedTouches[0]
                const dx = Math.abs(touch.clientX - touchStartPos.x)
                const dy = Math.abs(touch.clientY - touchStartPos.y)
                if (dx < 10 && dy < 10) {
                    highlightDevice(`switch-${switchId}`)
                    e.preventDefault()
                }
            }
        }
        touchStartPos = null
    })

    switchDiv.addEventListener('click', function (e) {
        // Only highlight if not dragging and click was quick
        if (!isDragging && !isDragClick(e) && (Date.now() - dragStartTime) < 200) {
            highlightDevice(`switch-${switchId}`)
        }
    })

    jsPlumbInstance.draggable(switchDiv, {
        containment: false,
        start: function () {
            isDragging = true
            isCardDragging = true
        },
        stop: function () {
            saveDevicePositions()
            // Reset drag state after a short delay
            setTimeout(() => {
                isDragging = false
                isCardDragging = false
            }, 50)
        }
    })

    // Prevent triggering any child clicks while dragging (capture phase)
    switchDiv.addEventListener('click', function (e) {
        if ((isDragging || isCardDragging) && e.target === switchDiv) {
            e.stopPropagation()
            e.preventDefault()
        }
    }, true)
    switchDiv.addEventListener('touchend', function (e) {
        if ((isDragging || isCardDragging) && e.target === switchDiv) {
            e.stopPropagation()
            e.preventDefault()
        }
    }, true)

    for (let i = 1; i <= buttonCount; i++) {
        const btnElement = document.getElementById(`switch-${switchId}-btn-${String.fromCharCode(96 + i)}`)

        if (!btnElement) {
            console.warn(`Button element not found: switch-${switchId}-btn-${String.fromCharCode(96 + i)}`)
            continue
        }

        jsPlumbInstance.makeSource(btnElement, {
            anchor: "Right",
            endpoint: ["Dot", { radius: 8 }],
            paintStyle: { fill: "#6366f1", stroke: "#4f46e5", strokeWidth: 2 },
            connectorStyle: { stroke: "#6366f1", strokeWidth: 3 },
            maxConnections: -1
        })
    }

    switches[switchId] = { name: switchName, buttonCount, element: switchDiv, color: savedColor }
    if (!isLoadingConnections && relays[switchId]) syncRelaySwitchButtons(switchId)

    // Apply saved color after DOM is ready
    if (savedColor) {
        applyDeviceColor(switchId)
    }
    if (zigbeeDevice) applyZigbeeControls(zigbeeDevice)
    if (switchId in State.presenceSensors) applyPresenceControls(switchId)
}

function applyZigbeeControls(config) {
    State.zigbeeDevices[config.switch_id] = config
    const card = document.getElementById(`switch-${config.switch_id}`)
    if (!card) return
    card.classList.add('zigbee-device')
    card.querySelectorAll('.button-type-toggle, .status-indicator, .ping-time, .signal-icon, .update-btn, .delete-btn').forEach(element => {
        element.hidden = true
    })
    let details = card.querySelector('.zigbee-details')
    if (!details) {
        details = document.createElement('div')
        details.className = 'zigbee-details'
        card.querySelector('.device-header').after(details)
    }
    const state = State.zigbeeStates[config.switch_id] || {}
    const fields = ['state', 'battery', 'temperature', 'humidity', 'linkquality']
        .filter(field => state[field] !== undefined && state[field] !== null)
        .map(field => `${field}: ${state[field]}`)
    details.textContent = `Zigbee · ${config.topic}${fields.length ? ' · ' + fields.join(', ') : ''}`
    const choices = [
        ['toggle', 'Light: Toggle'], ['on', 'Light: On'], ['off', 'Light: Off'],
        ['up', 'Blind: Up'], ['down', 'Blind: Down'], ['stop', 'Blind: Stop']
    ]
    for (const [buttonId, button] of Object.entries(config.buttons)) {
        const row = document.getElementById(`switch-${config.switch_id}-btn-${buttonId}`)
        if (!row) continue
        row.querySelector('.button-name').textContent = button.label
        let select = row.querySelector('.zigbee-command')
        if (!select) {
            select = document.createElement('select')
            select.className = 'zigbee-command'
            select.dataset.buttonId = buttonId
            select.title = 'Choose the command for connected outputs. For blinds, connect either output of the pair.'
            for (const [value, label] of choices) {
                const option = document.createElement('option')
                option.value = value
                option.textContent = label
                select.appendChild(option)
            }
            for (const event of ['pointerdown', 'mousedown', 'touchstart', 'click']) {
                select.addEventListener(event, event => event.stopPropagation())
            }
            select.addEventListener('change', () => {
                if (!wsManager.isConnected()) {
                    select.value = State.zigbeeDevices[config.switch_id].buttons[buttonId].command
                    showToast('Connect to Turbacz to save Zigbee commands', true)
                    return
                }
                select.disabled = true
                wsManager.send(JSON.stringify({ type: 'zigbee_command', switch_id: config.switch_id, button_id: buttonId, command: select.value }))
            })
            row.querySelector('.button-name').after(select)
        }
        select.setAttribute('aria-label', `${button.label} command`)
        select.value = button.command
        select.disabled = false
    }
}

// ========== PRESENCE SENSORS ==========
// Waveshare HMMD mmWave radars on ESP32-C3 SuperMinis. A card has three fixed
// inputs that are wired like switch buttons; the dialog edits the radar's range
// gates, absence delay and per-gate thresholds. The sensor confirms each change
// by reporting the values it read back from the radar.

const PRESENCE_GATES = 16
const PRESENCE_GATE_M = 0.7
const PRESENCE_DB_MAX = 96 // largest 32-bit threshold
const PRESENCE_ENERGY_SCALE_DB = 60 // gate energies are 16-bit, at most 48 dB
const PRESENCE_CONFIRM_TIMEOUT_MS = 15000
const PRESENCE_LIVE_SECONDS = 60
const PRESENCE_CALIBRATE_SECONDS = 20
const PRESENCE_CALIBRATE_SETTLE_SECONDS = 10 // time to leave before measuring
const PRESENCE_INPUTS = {
    a: ['Presence: on / off', 'Connected outputs turn on while someone is present and off once the area is clear.'],
    b: ['Arrival: on', 'Connected outputs turn on when presence is detected; the sensor never turns them off.'],
    c: ['Departure: off', 'Connected outputs turn off once the area is clear; the sensor never turns them on.']
}
const PRESENCE_CONFIRMATIONS = {
    apply: 'Sensor settings saved',
    factory: 'Sensor defaults restored',
    calibrate: 'Calibration applied',
    read: 'Sensor settings reloaded'
}

// Thresholds are raw radar energies; like the vendor's tool, show them in dB.
function presenceDb(raw) {
    return raw > 0 ? 10 * Math.log10(raw) : 0
}

function presenceRaw(db) {
    return Math.min(4294967295, Math.max(1, Math.round(10 ** (db / 10))))
}

function gateMeters(gate) {
    return `${(gate * PRESENCE_GATE_M).toFixed(1)} m`
}

function formatSeconds(seconds) {
    if (seconds < 60) return `${seconds} s`
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`
    return minutes % 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes / 60} h`
}

// [state, text, paused]: paused while the schedule stops presence switching outputs.
function presenceStatus(switchId) {
    const state = State.presenceStates[switchId]
    if (!online_switches.has(Number(switchId))) return ['offline', 'Offline', false]
    if (!state) return ['unknown', 'Waiting for the sensor…', false]
    if (state.radar === 0) return ['fault', '⚠ Radar not responding', false]
    const paused = state.active === 0
    const suffix = paused ? ' · ⏸ paused' : ''
    return state.presence
        ? ['occupied', `● Occupied · ${((state.distance || 0) / 100).toFixed(2)} m${suffix}`, paused]
        : ['clear', `○ Clear${suffix}`, paused]
}

function applyPresenceControls(switchId) {
    const card = document.getElementById(`switch-${switchId}`)
    if (!card) return
    card.classList.add('presence-sensor')
    card.querySelectorAll('.button-type-toggle').forEach(toggle => { toggle.hidden = true })
    for (const [buttonId, [label, title]] of Object.entries(PRESENCE_INPUTS)) {
        const row = document.getElementById(`switch-${switchId}-btn-${buttonId}`)
        if (!row) continue
        row.querySelector('.button-name').textContent = label
        row.title = title
    }
    if (!card.querySelector('.presence-config-btn')) {
        const badge = document.createElement('span')
        badge.className = 'presence-badge'
        badge.textContent = 'mmWave'
        card.querySelector('.device-header-identity').appendChild(badge)
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'card-action presence-config-btn'
        button.textContent = '⚙ Sensor'
        button.title = 'Detection range, absence delay and sensitivity'
        button.addEventListener('click', event => {
            event.stopPropagation()
            showPresenceModal(switchId)
        })
        card.querySelector('.device-header-actions').before(button)
        const status = document.createElement('div')
        status.className = 'presence-status'
        status.dataset.presenceStatus = switchId
        card.querySelector('.device-header').after(status)
    }
    updatePresenceStatus(switchId)
}

function updatePresenceStatus(switchId) {
    const [state, text, paused] = presenceStatus(switchId)
    document.querySelectorAll(`[data-presence-status="${switchId}"]`).forEach(element => {
        element.textContent = text
        element.dataset.state = state
        element.dataset.paused = String(paused)
    })
    if (State.presenceModal?.id === Number(switchId)) {
        renderPresenceSummary()
        renderPresenceActions()
        renderPresenceSchedule()
    }
}

// timeoutMs = 0 sends without waiting for a configuration report (live data).
function sendPresenceCommand(switchId, action, extra = {}, timeoutMs = PRESENCE_CONFIRM_TIMEOUT_MS) {
    const message = JSON.stringify({ type: 'presence_command', switch_id: Number(switchId), action, ...extra })
    if (!wsManager.isConnected() || !wsManager.send(message)) {
        showToast('Not connected to the server', true)
        return false
    }
    if (!timeoutMs) return true
    clearPresencePending(switchId)
    const key = String(switchId)
    State.presencePending.set(key, {
        action,
        timer: setTimeout(() => {
            State.presencePending.delete(key)
            renderPresenceForm()
            showToast(`${switchDisplayName(switchId)} did not confirm. Check that the sensor is online and its radar is wired.`, true)
        }, timeoutMs)
    })
    renderPresenceForm()
    return true
}

function clearPresencePending(switchId) {
    for (const [key, pending] of State.presencePending) {
        if (switchId !== undefined && key !== String(switchId)) continue
        clearTimeout(pending.timer)
        State.presencePending.delete(key)
    }
    renderPresenceForm()
}

function onPresenceConfig(switchId, config) {
    State.presenceSensors[switchId] = config
    const key = String(switchId)
    const pending = State.presencePending.get(key)
    if (pending) {
        clearTimeout(pending.timer)
        State.presencePending.delete(key)
        showToast(`${PRESENCE_CONFIRMATIONS[pending.action]} on ${switchDisplayName(switchId)}`)
    }
    const modal = State.presenceModal
    if (modal?.id !== Number(switchId)) return
    // Keep unsaved edits unless this report answers the dialog's own request.
    if (pending || !modal.dirty) {
        modal.draft = presenceDraft(config)
        modal.dirty = false
    }
    modal.calibrating = 0
    renderPresenceForm()
}

function onPresenceLive(msg) {
    const { switch_id: switchId, presence, distance } = msg
    State.presenceStates[switchId] = { ...State.presenceStates[switchId], presence, distance, radar: 1 }
    const modal = State.presenceModal
    if (modal?.id === Number(switchId)) {
        modal.energy = msg.energy
        modal.calibrating = msg.calibrating || 0
        renderPresenceEnergy()
    }
    updatePresenceStatus(switchId)
}

function presenceDraft(config) {
    return {
        min: config.min, max: config.max, delay: config.delay, led: Boolean(config.led),
        trigger: [...config.trigger], hold: [...config.hold]
    }
}

function showPresenceModal(switchId) {
    closePresenceModal()
    const config = State.presenceSensors[switchId]
    State.presenceModal = {
        id: Number(switchId), draft: config ? presenceDraft(config) : null,
        dirty: false, energy: null, calibrating: 0, live: false, liveTimer: null,
        schedule: presenceScheduleDraft(State.presenceSchedules[switchId] ?? null), scheduleDirty: false,
        schedulePending: null
    }
    document.getElementById('presenceModalTitle').textContent = `${switchDisplayName(switchId)} · presence sensor`
    document.getElementById('presenceLive').checked = false
    renderPresenceForm()
    renderPresenceScheduleFields()
    document.getElementById('presenceModal').classList.add('active')
    // Enter saves the section being edited.
    bindModalShortcuts('presenceModal', () => document.activeElement?.closest('#presenceSchedule')
        ? savePresenceSchedule() : applyPresenceConfig())
}

function closePresenceModal() {
    const modal = State.presenceModal
    if (!modal) return
    clearInterval(modal.liveTimer)
    clearTimeout(modal.schedulePending)
    // The sensor stops on its own within a minute if the server is unreachable.
    if (modal.live && wsManager.isConnected()) sendPresenceCommand(modal.id, 'live', { seconds: 0 }, 0)
    State.presenceModal = null
}

function setPresenceLive(enabled) {
    const modal = State.presenceModal
    if (!modal) return
    clearInterval(modal.liveTimer)
    modal.liveTimer = null
    modal.live = false
    if (!enabled) {
        modal.energy = null
        renderPresenceEnergy()
        sendPresenceCommand(modal.id, 'live', { seconds: 0 }, 0)
        return
    }
    // Streams are bounded on the sensor; renew while the dialog stays open.
    const renew = () => sendPresenceCommand(modal.id, 'live', { seconds: PRESENCE_LIVE_SECONDS }, 0)
    modal.live = renew()
    if (modal.live) modal.liveTimer = setInterval(renew, (PRESENCE_LIVE_SECONDS - 10) * 1000)
    else document.getElementById('presenceLive').checked = false
}

function renderPresenceForm() {
    const modal = State.presenceModal
    if (!modal) return
    const draft = modal.draft
    const dialog = document.getElementById('presenceModal')
    dialog.classList.toggle('presence-empty', !draft)
    const locked = !draft || State.presencePending.has(String(modal.id))
    dialog.querySelectorAll('[data-presence-field]').forEach(field => { field.disabled = locked })
    if (draft) {
        document.getElementById('presenceMinGate').value = draft.min
        document.getElementById('presenceMaxGate').value = draft.max
        document.getElementById('presenceDelay').value = draft.delay
        document.getElementById('presenceLed').checked = draft.led
        renderPresenceThresholds()
    }
    renderPresenceRange()
    renderPresenceEnergy()
    renderPresenceActions()
    renderPresenceSummary()
}

function renderPresenceThresholds() {
    const draft = State.presenceModal?.draft
    if (!draft) return
    document.querySelectorAll('#presenceGates input[data-key]').forEach(input => {
        input.value = presenceDb(draft[input.dataset.key][input.dataset.gate]).toFixed(2)
    })
}

function renderPresenceRange() {
    const draft = State.presenceModal?.draft
    if (!draft) return
    document.getElementById('presenceMinGateValue').textContent = `${gateMeters(draft.min)} · gate ${draft.min}`
    document.getElementById('presenceMaxGateValue').textContent = `${gateMeters(draft.max)} · gate ${draft.max}`
    document.getElementById('presenceDelayValue').textContent = formatSeconds(draft.delay)
    const fill = document.getElementById('presenceRangeFill')
    fill.style.left = `${draft.min / (PRESENCE_GATES - 1) * 100}%`
    fill.style.width = `${Math.max((draft.max - draft.min) / (PRESENCE_GATES - 1) * 100, 1)}%`
    document.querySelectorAll('#presenceGates .presence-gate[data-gate]').forEach(row => {
        const gate = Number(row.dataset.gate)
        row.classList.toggle('outside', gate < draft.min || gate > draft.max)
    })
}

function renderPresenceEnergy() {
    const modal = State.presenceModal
    if (!modal) return
    const scale = db => `${Math.min(db / PRESENCE_ENERGY_SCALE_DB, 1) * 100}%`
    document.querySelectorAll('#presenceGates .presence-gate[data-gate]').forEach(row => {
        const gate = Number(row.dataset.gate)
        const energy = modal.energy ? presenceDb(modal.energy[gate]) : null
        const bar = row.querySelector('.presence-energy-bar')
        bar.style.width = energy === null ? '0%' : scale(energy)
        row.querySelector('.presence-energy-value').textContent = energy === null ? '' : energy.toFixed(1)
        if (!modal.draft) return
        const trigger = presenceDb(modal.draft.trigger[gate])
        const hold = presenceDb(modal.draft.hold[gate])
        row.querySelector('.presence-energy-mark.trigger').style.left = scale(trigger)
        row.querySelector('.presence-energy-mark.hold').style.left = scale(hold)
        bar.classList.toggle('over-trigger', energy !== null && energy > trigger)
        bar.classList.toggle('over-hold', energy !== null && energy > hold && energy <= trigger)
    })
    renderPresenceActions()
}

function renderPresenceActions() {
    const modal = State.presenceModal
    if (!modal) return
    const pending = State.presencePending.get(String(modal.id))
    const unavailable = Boolean(pending) || !online_switches.has(modal.id)
    const apply = document.getElementById('presenceApply')
    apply.disabled = unavailable || !modal.draft
    apply.textContent = pending?.action === 'apply' ? 'Applying…' : 'Apply'
    const calibrate = document.getElementById('presenceCalibrate')
    calibrate.disabled = unavailable || !modal.draft
    calibrate.textContent = pending?.action !== 'calibrate' ? 'Calibrate'
        : modal.calibrating ? `Calibrating… ${modal.calibrating} s` : 'Calibrating…'
    document.getElementById('presenceDefaults').disabled = unavailable
    document.getElementById('presenceReload').disabled = unavailable
    document.getElementById('presenceLive').disabled = !online_switches.has(modal.id)
}

function renderPresenceSummary() {
    const modal = State.presenceModal
    if (!modal) return
    const [state, text] = presenceStatus(modal.id)
    const parts = [text]
    const fw = State.presenceSensors[modal.id]?.fw
    if (fw) parts.push(`radar ${fw}`)
    if (!modal.draft) parts.push('waiting for the sensor to report its settings')
    else if (modal.dirty) parts.push('unsaved changes')
    if (modal.scheduleDirty) parts.push('unsaved schedule')
    const summary = document.getElementById('presenceSummary')
    summary.textContent = parts.join(' · ')
    summary.dataset.state = state
    const presence = State.presenceStates[modal.id] || {}
    const target = document.getElementById('presenceRangeTarget')
    target.hidden = state !== 'occupied'
    target.style.left = `${Math.min((presence.distance || 0) / ((PRESENCE_GATES - 1) * PRESENCE_GATE_M * 100), 1) * 100}%`
}

function markPresenceDirty() {
    State.presenceModal.dirty = true
    renderPresenceRange()
    renderPresenceEnergy()
    renderPresenceSummary()
}

function shiftPresenceThresholds(db) {
    const draft = State.presenceModal?.draft
    if (!draft) return
    for (const key of ['trigger', 'hold']) {
        draft[key] = draft[key].map(raw => presenceRaw(Math.min(PRESENCE_DB_MAX, Math.max(0, presenceDb(raw) + db))))
    }
    renderPresenceThresholds()
    markPresenceDirty()
}

function applyPresenceConfig() {
    const modal = State.presenceModal
    if (!modal?.draft || State.presencePending.has(String(modal.id))) return
    const { min, max, delay, led, trigger, hold } = modal.draft
    if (hold.some((value, gate) => value > trigger[gate])
        && !confirm('Some hold thresholds are above their trigger thresholds, so presence would end right after it starts. Apply anyway?')) return
    sendPresenceCommand(modal.id, 'apply', { config: { min, max, delay, trigger, hold, led } })
}

function calibratePresence() {
    const modal = State.presenceModal
    const total = PRESENCE_CALIBRATE_SETTLE_SECONDS + PRESENCE_CALIBRATE_SECONDS
    if (!modal || !confirm(`Leave the detection area within ${PRESENCE_CALIBRATE_SETTLE_SECONDS} seconds. `
        + `The sensor then measures the empty area for ${PRESENCE_CALIBRATE_SECONDS} seconds and replaces every threshold.`)) return
    modal.calibrating = total
    sendPresenceCommand(modal.id, 'calibrate', { seconds: PRESENCE_CALIBRATE_SECONDS },
        total * 1000 + PRESENCE_CONFIRM_TIMEOUT_MS)
}

function restorePresenceDefaults() {
    const modal = State.presenceModal
    if (!modal || !confirm('Restore the radar defaults: 0–8.4 m, a 30 s delay and the vendor thresholds?')) return
    sendPresenceCommand(modal.id, 'factory')
}

function initPresenceModal() {
    const gates = document.getElementById('presenceGates')
    if (!gates) return
    for (let gate = 0; gate < PRESENCE_GATES; gate++) {
        const row = document.createElement('div')
        row.className = 'presence-gate'
        row.dataset.gate = gate
        const index = document.createElement('span')
        index.textContent = gate
        const distance = document.createElement('span')
        distance.textContent = gateMeters(gate)
        row.append(index, distance)
        for (const key of ['trigger', 'hold']) {
            const input = document.createElement('input')
            Object.assign(input, { type: 'number', min: '0', max: String(PRESENCE_DB_MAX), step: '0.01' })
            input.dataset.key = key
            input.dataset.gate = gate
            input.dataset.presenceField = ''
            input.setAttribute('aria-label', `Gate ${gate} ${key} threshold in dB`)
            row.appendChild(input)
        }
        const meter = document.createElement('div')
        meter.className = 'presence-energy'
        for (const part of ['presence-energy-bar', 'presence-energy-mark hold', 'presence-energy-mark trigger', 'presence-energy-value']) {
            const element = document.createElement('span')
            element.className = part
            meter.appendChild(element)
        }
        row.appendChild(meter)
        gates.appendChild(row)
    }
    gates.addEventListener('change', event => {
        const { key, gate } = event.target.dataset
        const draft = State.presenceModal?.draft
        if (!draft || !key) return
        const db = Number(event.target.value)
        if (event.target.value !== '' && db >= 0 && db <= PRESENCE_DB_MAX) {
            draft[key][gate] = presenceRaw(db)
            markPresenceDirty()
        }
        event.target.value = presenceDb(draft[key][gate]).toFixed(2)
    })

    const minGate = document.getElementById('presenceMinGate')
    const maxGate = document.getElementById('presenceMaxGate')
    const onRange = changed => {
        const draft = State.presenceModal?.draft
        if (!draft) return
        draft.min = Number(minGate.value)
        draft.max = Number(maxGate.value)
        // Dragging one end past the other moves both.
        if (draft.min > draft.max) {
            if (changed === minGate) draft.max = draft.min
            else draft.min = draft.max
            minGate.value = draft.min
            maxGate.value = draft.max
        }
        markPresenceDirty()
    }
    minGate.addEventListener('input', () => onRange(minGate))
    maxGate.addEventListener('input', () => onRange(maxGate))

    const delay = document.getElementById('presenceDelay')
    delay.addEventListener('input', () => {
        const draft = State.presenceModal?.draft
        const seconds = Number(delay.value)
        if (!draft || delay.value === '' || !Number.isInteger(seconds) || seconds < 0 || seconds > 65535) return
        draft.delay = seconds
        markPresenceDirty()
    })
    delay.addEventListener('change', () => {
        const draft = State.presenceModal?.draft
        if (draft) delay.value = draft.delay
    })
    document.getElementById('presenceLed').addEventListener('change', event => {
        const draft = State.presenceModal?.draft
        if (!draft) return
        draft.led = event.target.checked
        markPresenceDirty()
    })
    document.querySelectorAll('[data-presence-shift]').forEach(button => {
        button.addEventListener('click', () => shiftPresenceThresholds(Number(button.dataset.presenceShift)))
    })
    document.getElementById('presenceLive').addEventListener('change', event => setPresenceLive(event.target.checked))
    document.getElementById('presenceApply').addEventListener('click', applyPresenceConfig)
    document.getElementById('presenceCalibrate').addEventListener('click', calibratePresence)
    document.getElementById('presenceDefaults').addEventListener('click', restorePresenceDefaults)
    document.getElementById('presenceReload').addEventListener('click', () => {
        if (State.presenceModal) sendPresenceCommand(State.presenceModal.id, 'read')
    })
}

initPresenceModal()

// ========== PRESENCE SCHEDULES ==========
// A daily pause stored in Turbacz: {from, to}, each {time: 'HH:MM'} or
// {sun: 'sunrise' | 'sunset', offset: minutes after it}. Turbacz sends the
// sensor the pauses of the next days, which it then follows on its own.

const PRESENCE_SUN_OFFSET_MAX = 240
const PRESENCE_SCHEDULE_DEFAULT = { from: { time: '23:00' }, to: { time: '06:00' } }
// As in Turbacz: a pause passes midnight when it starts later in the day than
// it ends, with sunrise counted at 06:00 and sunset at 18:00.
const PRESENCE_NOMINAL_MINUTE = { sunrise: 6 * 60, sunset: 18 * 60 }

function clockMinutes(text) {
    const [hours, minutes] = text.split(':').map(Number)
    return hours * 60 + minutes
}

function formatClock(minutes) {
    const wrapped = ((minutes % 1440) + 1440) % 1440
    return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`
}

// Draft ends keep a time and an offset, so switching kinds keeps both.
function presenceScheduleDraft(schedule) {
    const end = (saved, fallback) => saved && 'sun' in saved
        ? { kind: saved.sun, time: fallback.time, offset: saved.offset }
        : { kind: 'time', time: saved?.time || fallback.time, offset: 0 }
    return {
        enabled: Boolean(schedule),
        from: end(schedule?.from, PRESENCE_SCHEDULE_DEFAULT.from),
        to: end(schedule?.to, PRESENCE_SCHEDULE_DEFAULT.to)
    }
}

function presenceScheduleValue(draft) {
    if (!draft.enabled) return null
    const end = ({ kind, time, offset }) => kind === 'time' ? { time } : { sun: kind, offset }
    return { from: end(draft.from), to: end(draft.to) }
}

// Stored schedules come back with their keys reordered.
function sameSchedule(a, b) {
    const key = schedule => JSON.stringify(presenceScheduleValue(presenceScheduleDraft(schedule)))
    return key(a) === key(b)
}

// Why a draft cannot be saved, or null. Turbacz closes the connection on an
// invalid schedule, so this checks the same.
function presenceScheduleProblem(draft) {
    if (!draft.enabled) return null
    for (const end of [draft.from, draft.to]) {
        if (end.kind === 'time') {
            if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(end.time)) return 'Enter the time the pause starts and ends.'
        } else if (!State.presenceToday.sunrise) {
            return 'Sunrise and sunset need the home\'s location. Turbacz finds it from its IP address once it reaches '
                + 'the internet, or set latitude and longitude under [location] in turbacz.toml.'
        } else if (!Number.isInteger(end.offset) || Math.abs(end.offset) > PRESENCE_SUN_OFFSET_MAX) {
            return `Offsets from the sun are whole minutes, at most ${PRESENCE_SUN_OFFSET_MAX} before or after it.`
        }
    }
    const { from, to } = presenceScheduleValue(draft)
    if (JSON.stringify(from) === JSON.stringify(to)) return 'The pause must end at another time than it starts.'
    return null
}

function describeScheduleEnd(end) {
    if (end.kind === 'time') return end.time
    if (!end.offset) return end.kind
    return `${Math.abs(end.offset)} min ${end.offset > 0 ? 'after' : 'before'} ${end.kind}`
}

// Today's minute of the day of an end, or null without today's sun times.
function scheduleEndToday(end) {
    if (end.kind === 'time') return clockMinutes(end.time)
    const event = State.presenceToday[end.kind]
    return event ? clockMinutes(event) + end.offset : null
}

function presenceSchedulePreview(draft) {
    if (!draft.enabled) return 'The sensor works at all hours.'
    const text = `Paused every day from ${describeScheduleEnd(draft.from)} to ${describeScheduleEnd(draft.to)}.`
    const start = scheduleEndToday(draft.from)
    const end = scheduleEndToday(draft.to)
    if ((draft.from.kind === 'time' && draft.to.kind === 'time') || start === null || end === null) return text
    const nominal = e => e.kind === 'time' ? clockMinutes(e.time) : (PRESENCE_NOMINAL_MINUTE[e.kind] + e.offset + 1440) % 1440
    const place = State.presenceToday.ipPlace
    const where = place ? ` Sunrise and sunset for ${place}, found from the IP address.` : ''
    if (nominal(draft.from) <= nominal(draft.to) && start >= end) return `${text} No pause today.${where}`
    return `${text} Today ${formatClock(start)}–${formatClock(end)}.${where}`
}

// Input values, when the dialog opens or its draft is replaced.
function renderPresenceScheduleFields() {
    const draft = State.presenceModal?.schedule
    if (!draft) return
    document.getElementById('presencePause').checked = draft.enabled
    for (const key of ['from', 'to']) {
        const row = document.querySelector(`#presenceSchedule [data-end="${key}"]`)
        row.querySelector('[data-end-kind]').value = draft[key].kind
        row.querySelector('[data-end-time]').value = draft[key].time
        row.querySelector('[data-end-offset]').value = draft[key].offset
    }
    renderPresenceSchedule()
}

function renderPresenceSchedule() {
    const modal = State.presenceModal
    if (!modal) return
    const draft = modal.schedule
    const located = Boolean(State.presenceToday.sunrise)
    const locked = Boolean(modal.schedulePending)
    document.querySelectorAll('#presenceSchedule [data-schedule-field]').forEach(field => { field.disabled = locked })
    document.getElementById('presenceScheduleEnds').hidden = !draft.enabled
    for (const key of ['from', 'to']) {
        const row = document.querySelector(`#presenceSchedule [data-end="${key}"]`)
        const time = draft[key].kind === 'time'
        row.querySelector('[data-end-time]').hidden = !time
        row.querySelector('.presence-schedule-offset').hidden = time
        // Without a location sun events cannot be chosen, only kept if saved.
        row.querySelectorAll('option[value="sunrise"], option[value="sunset"]').forEach(option => {
            option.disabled = !located && draft[key].kind !== option.value
        })
    }
    const problem = presenceScheduleProblem(draft)
    const state = State.presenceStates[modal.id]
    const unsupported = draft.enabled && state && 'radar' in state && !('active' in state)
    const preview = document.getElementById('presenceSchedulePreview')
    preview.textContent = problem || presenceSchedulePreview(draft)
        + (unsupported ? ' The sensor\'s firmware has no schedules: update it to apply the pause.' : '')
    preview.classList.toggle('warning', Boolean(problem) || unsupported)
    document.getElementById('presenceScheduleZone').textContent =
        State.presenceToday.zone ? `Times in ${State.presenceToday.zone}` : ''
    const save = document.getElementById('presenceScheduleSave')
    save.disabled = locked || !modal.scheduleDirty || Boolean(problem)
    save.textContent = locked ? 'Saving…' : 'Save schedule'
}

function editPresenceSchedule(change) {
    const modal = State.presenceModal
    if (!modal) return
    change(modal.schedule)
    modal.scheduleDirty = !sameSchedule(presenceScheduleValue(modal.schedule), State.presenceSchedules[modal.id] ?? null)
    renderPresenceSchedule()
    renderPresenceSummary()
}

function savePresenceSchedule() {
    const modal = State.presenceModal
    if (!modal || modal.schedulePending || !modal.scheduleDirty) return
    const problem = presenceScheduleProblem(modal.schedule)
    if (problem) {
        showToast(problem, true)
        return
    }
    const schedule = presenceScheduleValue(modal.schedule)
    if (!wsManager.isConnected() || !wsManager.send(JSON.stringify({ type: 'presence_schedule', switch_id: modal.id, schedule }))) {
        showToast('Not connected to the server', true)
        return
    }
    // Turbacz confirms by sending the stored schedule to every RCM.
    modal.schedulePending = setTimeout(() => {
        modal.schedulePending = null
        renderPresenceSchedule()
        showToast(`The schedule of ${switchDisplayName(modal.id)} was not saved. Check the connection to the server.`, true)
    }, PRESENCE_CONFIRM_TIMEOUT_MS)
    renderPresenceSchedule()
}

function onPresenceSchedule(switchId, schedule) {
    State.presenceSchedules[switchId] = schedule
    const modal = State.presenceModal
    if (modal?.id !== Number(switchId)) return
    const own = modal.schedulePending
    if (own) {
        clearTimeout(own)
        modal.schedulePending = null
        showToast(schedule ? `Schedule saved on ${switchDisplayName(switchId)}` : `Schedule removed from ${switchDisplayName(switchId)}`)
    }
    // Keep unsaved edits unless this answers the dialog's own request.
    if (own || !modal.scheduleDirty) {
        modal.schedule = presenceScheduleDraft(schedule)
        renderPresenceScheduleFields()
    }
    editPresenceSchedule(() => {})
}

function initPresenceSchedule() {
    const section = document.getElementById('presenceSchedule')
    if (!section) return
    document.getElementById('presencePause').addEventListener('change', event => {
        editPresenceSchedule(draft => { draft.enabled = event.target.checked })
    })
    for (const key of ['from', 'to']) {
        const row = section.querySelector(`[data-end="${key}"]`)
        row.querySelector('[data-end-kind]').addEventListener('change', event => {
            editPresenceSchedule(draft => { draft[key].kind = event.target.value })
        })
        row.querySelector('[data-end-time]').addEventListener('input', event => {
            editPresenceSchedule(draft => { draft[key].time = event.target.value })
        })
        const offset = row.querySelector('[data-end-offset]')
        offset.addEventListener('input', () => {
            editPresenceSchedule(draft => { draft[key].offset = offset.value === '' ? NaN : Number(offset.value) })
        })
    }
    document.getElementById('presenceScheduleSave').addEventListener('click', savePresenceSchedule)
}

initPresenceSchedule()

function copyIdToClipboard(id, element) {
    navigator.clipboard.writeText(id).then(() => {
        // Get element position
        const rect = element.getBoundingClientRect()

        // Create message element
        const message = document.createElement('div')
        message.textContent = `ID ${id} copied!`
        message.style.cssText = `
position: fixed;
top: ${rect.top - 40}px;
left: ${rect.left + rect.width / 2}px;
transform: translateX(-50%);
background: #10b981;
color: white;
padding: 8px 16px;
border-radius: 6px;
font-weight: 500;
font-size: 12px;
z-index: 10000;
box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
pointer-events: none;
`
        document.body.appendChild(message)

        // Remove after 1.5 seconds
        setTimeout(() => {
            message.remove()
        }, 1500)
    }).catch(err => {
        console.error('Failed to copy ID:', err)
    })
}

function parseOutputMeta(outputMetaRaw, fallbackName) {
    if (Array.isArray(outputMetaRaw)) {
        return {
            name: outputMetaRaw[0] || fallbackName,
            sectionId: outputMetaRaw[1],
            outputIdx: outputMetaRaw[2],
            autoOffSeconds: normalizeAutoOffSeconds(outputMetaRaw[3] || 0)
        }
    }

    return {
        name: outputMetaRaw || fallbackName,
        sectionId: null,
        outputIdx: null,
        autoOffSeconds: 0
    }
}

const AUTO_OFF_STEP_SECONDS = 15
const AUTO_OFF_MAX_SECONDS = 30 * 60

function normalizeAutoOffSeconds(rawSeconds) {
    const parsed = Number(rawSeconds || 0)
    if (!Number.isFinite(parsed) || parsed <= 0) {
        return 0
    }

    const rounded = Math.round(parsed / AUTO_OFF_STEP_SECONDS) * AUTO_OFF_STEP_SECONDS
    return Math.min(Math.max(rounded, 0), AUTO_OFF_MAX_SECONDS)
}

function formatAutoOff(seconds) {
    const value = Math.max(Number(seconds || 0), 0)
    if (value <= 0) return 'off'
    if (value < 60) return `${value}s`
    if (value % 60 === 0) return `${Math.floor(value / 60)}m`
    return `${Math.floor(value / 60)}m ${value % 60}s`
}

function formatAutoOffBadge(seconds) {
    const value = Math.max(Number(seconds || 0), 0)
    return value > 0 ? `⏱ ${formatAutoOff(value)}` : ''
}

async function saveOutputConfig(relayId, outputId, outputName, autoOffSeconds, showFeedback = false) {
    const normalizedAutoOff = normalizeAutoOffSeconds(autoOffSeconds)
    const result = await postForm('/lights/name_output', {
        relay_id: relayId,
        output_id: outputId,
        output_name: outputName,
        auto_off_seconds: normalizedAutoOff
    }, false)

    if (result === null) {
        if (showFeedback) {
            showToast('Failed to save auto-off delay', true)
        }
        return false
    }

    const currentOutput = relays[relayId].outputs[outputId]
    const currentMeta = parseOutputMeta(currentOutput, outputName)
    relays[relayId].outputs[outputId] = [outputName, currentMeta.sectionId, currentMeta.outputIdx, normalizedAutoOff]

    const outputElement = document.querySelector(`#relay-${relayId}-output-${outputId} .output-name`)
    if (outputElement) {
        outputElement.textContent = outputName
    }

    const autoOffSlider = document.getElementById(`relay-${relayId}-auto-off-slider-${outputId}`)
    if (autoOffSlider) {
        autoOffSlider.value = String(normalizedAutoOff)
    }

    const autoOffLabel = document.getElementById(`relay-${relayId}-auto-off-value-${outputId}`)
    if (autoOffLabel) {
        autoOffLabel.textContent = formatAutoOff(normalizedAutoOff)
        autoOffLabel.title = normalizedAutoOff > 0 ? `Auto off after ${normalizedAutoOff}s` : 'Auto off disabled'
    }

    const autoOffBadge = document.getElementById(`relay-${relayId}-auto-off-badge-${outputId}`)
    if (autoOffBadge) {
        autoOffBadge.textContent = formatAutoOffBadge(normalizedAutoOff)
        autoOffBadge.title = normalizedAutoOff > 0 ? `Turns off after ${normalizedAutoOff}s` : ''
    }

    // Send only changed timer to root to avoid full mesh resync on every slider change.
    wsManager.send(JSON.stringify({
        type: 'auto_off_update',
        relay_id: relayId,
        output_id: outputId,
        auto_off_seconds: normalizedAutoOff
    }))

    if (showFeedback) {
        showToast(normalizedAutoOff > 0 ? `Auto-off set to ${formatAutoOff(normalizedAutoOff)}` : 'Auto-off disabled')
    }

    return true
}

function createRelay(relayId, relayName, outputs, x, y, outputsCount = 8) {
    if (!Number.isSafeInteger(relayId) || relayId < 1 || !Number.isInteger(outputsCount) || outputsCount < 1 || outputsCount > 16) return
    const savedPos = getSavedPosition(`relay-${relayId}`, x, y)

    const relayDiv = document.createElement('div')
    relayDiv.id = `relay-${relayId}`
    relayDiv.className = 'device-box relay-box'
    relayDiv.style.left = `${savedPos.x}px`
    relayDiv.style.top = `${savedPos.y}px`
    relayDiv.style.zIndex = '100'

    // Build pairMap for this relay: outputId -> {role, partner}
    const pairMap = {}
    const relayPairs = State.blindPairs[String(relayId)] || State.blindPairs[relayId] || []
    relayPairs.forEach(([powerId, dirId]) => {
        if (![powerId, dirId].every(id => typeof id === 'string' && /^[a-p]$/.test(id) && id.charCodeAt(0) - 96 <= outputsCount) || powerId === dirId) return
        pairMap[powerId] = { role: 'power', partner: dirId }
        pairMap[dirId] = { role: 'direction', partner: powerId }
    })

    function buildOutputItemHTML(outputId, extraBadgeHTML = '', extraClass = '') {
        const idx = outputId.charCodeAt(0) - 96
        const outputMetaRaw = outputs[outputId] || [`Output ${idx}`, 1, idx - 1, 0]
        const outputMeta = parseOutputMeta(outputMetaRaw, `Output ${idx}`)
        const autoOffSeconds = outputMeta.autoOffSeconds
        return `
            <div class="output-item ${extraClass}" id="relay-${relayId}-output-${outputId}">
                <span><img class="item-icon light-bulb-${relayId}-${outputId}" src="/static/data/img/off.png" alt="switch" style="cursor: pointer;"></span>
                <span class="output-name output-name-${relayId}-${outputId}" style="cursor: pointer;"></span>
                ${extraBadgeHTML}
                <span class="output-auto-off-badge" id="relay-${relayId}-auto-off-badge-${outputId}" title="${autoOffSeconds > 0 ? `Turns off after ${autoOffSeconds}s` : ''}">${formatAutoOffBadge(autoOffSeconds)}</span>
                <div class="output-inline-controls" title="Auto-off delay">
                    <span class="output-inline-icon">⏱</span>
                    <input
                        type="range"
                        class="auto-off-slider"
                        id="relay-${relayId}-auto-off-slider-${outputId}"
                        min="0"
                        max="${AUTO_OFF_MAX_SECONDS}"
                        step="${AUTO_OFF_STEP_SECONDS}"
                        value="${autoOffSeconds}"
                    >
                    <span class="auto-off-value" id="relay-${relayId}-auto-off-value-${outputId}" title="${autoOffSeconds > 0 ? `Auto off after ${autoOffSeconds}s` : 'Auto off disabled'}">${formatAutoOff(autoOffSeconds)}</span>
                </div>
            </div>`
    }

    let outputsHTML = ''
    const renderedOutputs = new Set()

    for (let i = 1; i <= outputsCount; i++) {
        const outputId = String.fromCharCode(96 + i)
        if (renderedOutputs.has(outputId)) continue

        const pairInfo = pairMap[outputId]

        if (pairInfo && pairInfo.role === 'power') {
            const dirId = pairInfo.partner
            renderedOutputs.add(dirId)
            outputsHTML += `
                <div class="blind-pair-group">
                    <div class="blind-pair-header">
                        <span>🪟 Roller Blind</span>
                        <div style="display:flex;gap:0.3rem;">
                            <button class="blind-swap-btn" data-blind-action="swap" data-output="${outputId}" data-direction="${dirId}" title="Swap power and direction roles">⇅ Swap</button>
                            <button class="blind-unlink-btn" data-blind-action="unlink" data-output="${outputId}" title="Unlink blind pair">✕ Unlink</button>
                        </div>
                    </div>
                    ${buildOutputItemHTML(outputId, '<span class="blind-role-badge">Power ⏻</span>')}
                    <div class="blind-pair-connector">🪟</div>
                    ${buildOutputItemHTML(dirId, '<span class="blind-role-badge">Direction ↕</span>')}
                </div>`
        } else if (!pairInfo) {
            // Unpaired output — add a link button
            const linkBtn = `<button class="blind-link-btn" data-blind-action="link" data-output="${outputId}" title="Link as roller blind">🔗 Link</button>`
            outputsHTML += buildOutputItemHTML(outputId, linkBtn)
        }
        // direction outputs are rendered inside their pair group above
    }

    const isOnline = online_relays.has(relayId)
    const isUpToDate = up_to_date_devices[relayId]
    let statusClass
    if (!isOnline) {
        statusClass = 'status-offline' // red
    } else if (isUpToDate) {
        statusClass = 'status-online' // green
    } else {
        statusClass = 'status-outdated' // orange/yellow
    }
    const statusDot = `<span class="status-indicator ${statusClass}"></span>`
    const rssiRelay = devices_rssi[relayId]
    const rssiTitleRelay = rssiRelay !== undefined ? `RSSI: ${rssiRelay} dBm` : 'RSSI: N/A'
    const pingRelay = devices_ping_times[relayId]
    const pingTextRelay = pingRelay !== undefined ? `${pingRelay} ms` : '-'
    const pingTitleRelay = pingRelay !== undefined ? `Ping: ${pingRelay} ms` : 'Ping: N/A'

    relayDiv.innerHTML = `
                <div class="device-header">
                    <div class="device-title-row">
                        ${statusDot}
                        <div class="device-name device-name-relay-${relayId}" title="Rename"></div>
                        <span class="device-metrics">
                            <span class="ping-time ping-time-relay-${relayId}" title="${pingTitleRelay}">${pingTextRelay}</span>
                            <span class="signal-icon signal-icon-relay-${relayId}" title="${rssiTitleRelay}">${getRssiIcon(rssiRelay)}</span>
                        </span>
                    </div>
                    <div class="device-meta-row">
                        <span class="device-header-identity">
                            <span class="device-id" title="ID ${relayId} (click to copy)" onclick="event.stopPropagation(); copyIdToClipboard(${relayId}, this)">ID: ${relayId}</span>
                        </span>
                        <div class="device-header-actions">
                            <button class="card-action disconnect-btn" type="button" onclick="event.stopPropagation(); removeAllDeviceConnections('relay-${relayId}')" title="Remove all connections" aria-label="Remove all connections">✂</button>
                            <button class="card-action hide-btn" type="button" onclick="event.stopPropagation(); hideDevice(${relayId}, 'relay')" title="Hide device" aria-label="Hide device">👁️</button>
                            <button class="card-action update-btn update-btn-relay" type="button" onclick="event.stopPropagation(); updateDevice(${relayId}, 'relay')" title="Update firmware" aria-label="Update firmware">⟳</button>
                            <button class="card-action delete-btn" type="button" onclick="event.stopPropagation(); deleteRelay(${relayId})" title="Delete relay" aria-label="Delete relay">✕</button>
                        </div>
                    </div>
                </div>
                ${outputsHTML}
            `
    relayDiv.querySelectorAll('[data-blind-action]').forEach(button => {
        button.addEventListener('click', event => {
            event.stopPropagation()
            const { blindAction, output, direction } = button.dataset
            if (blindAction === 'swap') swapBlindPair(relayId, output, direction)
            else if (blindAction === 'unlink') removeBlindPair(relayId, output)
            else startBlindLink(relayId, output)
        })
    })
    relayDiv.querySelector('.device-name').textContent = relayName
    for (let i = 1; i <= outputsCount; i++) {
        const id = String.fromCharCode(96 + i)
        const label = relayDiv.querySelector(`.output-name-${relayId}-${id}`)
        if (label) label.textContent = parseOutputMeta(outputs[id], `Output ${i}`).name
    }

    document.getElementById('canvas').appendChild(relayDiv)

    // Add click and touch handlers for light bulbs and output names
    for (let i = 1; i <= outputsCount; i++) {
        const outputId = String.fromCharCode(96 + i)

        // Intercept clicks on linking-target outputs to complete the blind pair
        const outputItemEl = relayDiv.querySelector(`#relay-${relayId}-output-${outputId}`)
        if (outputItemEl) {
            outputItemEl.addEventListener('click', (e) => {
                if (State.blindLinkSource && outputItemEl.classList.contains('blind-linking-target')) {
                    e.stopPropagation()
                    completeBlindLink(relayId, outputId)
                }
            }, true)
        }

        // Light bulb toggle
        const bulbElement = relayDiv.querySelector(`.light-bulb-${relayId}-${outputId}`)
        if (bulbElement) {
            addClickAndTouchHandler(bulbElement, (e) => {
                e.stopPropagation()
                changeSwitchState(relayId, outputId)
            })
        }

        // Output name edit
        const nameElement = relayDiv.querySelector(`.output-name-${relayId}-${outputId}`)
        if (nameElement) {
            addClickAndTouchHandler(nameElement, (e) => {
                e.stopPropagation()
                editOutputName(relayId, outputId)
            })
        }

        const autoOffSlider = relayDiv.querySelector(`#relay-${relayId}-auto-off-slider-${outputId}`)
        if (autoOffSlider) {
            const autoOffLabel = relayDiv.querySelector(`#relay-${relayId}-auto-off-value-${outputId}`)

            const stopProp = (e) => {
                e.stopPropagation()
            }
            autoOffSlider.addEventListener('pointerdown', stopProp)
            autoOffSlider.addEventListener('click', stopProp)
            autoOffSlider.addEventListener('touchstart', stopProp, { passive: true })

            autoOffSlider.addEventListener('input', (e) => {
                if (autoOffLabel) {
                    const seconds = parseInt(e.target.value || '0')
                    autoOffLabel.textContent = formatAutoOff(seconds)
                    autoOffLabel.title = seconds > 0 ? `Auto off after ${seconds}s` : 'Auto off disabled'
                }
            })

            autoOffSlider.addEventListener('change', async (e) => {
                const seconds = normalizeAutoOffSeconds(e.target.value || '0')
                const currentOutput = relays[relayId].outputs[outputId]
                const currentMeta = parseOutputMeta(currentOutput, `Output ${outputId.charCodeAt(0) - 96}`)
                await saveOutputConfig(relayId, outputId, currentMeta.name, seconds, true)
            })
        }
    }

    // Device name edit
    const deviceNameElement = relayDiv.querySelector(`.device-name-relay-${relayId}`)
    if (deviceNameElement) {
        addClickAndTouchHandler(deviceNameElement, (e) => {
            e.stopPropagation()
            editDeviceName('relay', relayId)
        })
    }

    let isDragging = false
    let dragStartTime = 0
    let touchStartPos = null

    // Bring device to front on interaction
    function bringToFront() {
        relayDiv.style.zIndex = String(++topCardZIndex)
    }

    relayDiv.addEventListener('mousedown', function () {
        isDragging = false
        dragStartTime = Date.now()
        bringToFront()
    })

    relayDiv.addEventListener('touchstart', function (e) {
        isDragging = false
        dragStartTime = Date.now()
        bringToFront()
        if (e.touches.length === 1) {
            touchStartPos = {
                x: e.touches[0].clientX,
                y: e.touches[0].clientY
            }
        }
    })

    relayDiv.addEventListener('touchend', function (e) {
        // Check if it was a tap (not a drag) and quick
        if (!isDragging && (Date.now() - dragStartTime) < 200) {
            // Verify minimal movement (tap, not swipe)
            if (touchStartPos && e.changedTouches.length > 0) {
                const touch = e.changedTouches[0]
                const dx = Math.abs(touch.clientX - touchStartPos.x)
                const dy = Math.abs(touch.clientY - touchStartPos.y)
                if (dx < 10 && dy < 10) {
                    highlightDevice(`relay-${relayId}`)
                    e.preventDefault()
                }
            }
        }
        touchStartPos = null
    })

    relayDiv.addEventListener('click', function (e) {
        // Only highlight if not dragging and click was quick
        if (!isDragging && !isDragClick(e) && (Date.now() - dragStartTime) < 200) {
            highlightDevice(`relay-${relayId}`)
        }
    })

    jsPlumbInstance.draggable(relayDiv, {
        containment: false,
        start: function () {
            isDragging = true
            isCardDragging = true
        },
        stop: function () {
            saveDevicePositions()
            // Reset drag state after a short delay
            setTimeout(() => {
                isDragging = false
                isCardDragging = false
            }, 50)
        }
    })

    // Prevent triggering any child clicks while dragging (capture phase)
    relayDiv.addEventListener('click', function (e) {
        if ((isDragging || isCardDragging) && e.target === relayDiv) {
            e.stopPropagation()
            e.preventDefault()
        }
    }, true)
    relayDiv.addEventListener('touchend', function (e) {
        if ((isDragging || isCardDragging) && e.target === relayDiv) {
            e.stopPropagation()
            e.preventDefault()
        }
    }, true)

    for (let i = 1; i <= outputsCount; i++) {
        const outputElement = document.getElementById(`relay-${relayId}-output-${String.fromCharCode(96 + i)}`)

        if (!outputElement) {
            console.warn(`Output element not found: relay-${relayId}-output-${String.fromCharCode(96 + i)}`)
            continue
        }

        jsPlumbInstance.makeTarget(outputElement, {
            anchor: "Left",
            endpoint: ["Dot", { radius: 8 }],
            paintStyle: { fill: "#f59e0b", stroke: "#d97706", strokeWidth: 2 },
        })
    }

    relays[relayId] = { name: relayName, outputs, outputsCount, element: relayDiv }
    if (!isLoadingConnections && switches[relayId]) syncRelaySwitchButtons(relayId)
}

// ========== UI UPDATES ==========

function updateOnlineStatus() {
    // Update all switches
    for (let switchId in switches) {
        const element = document.getElementById(`switch-${switchId}`)
        if (element) {
            const indicator = element.querySelector('.status-indicator')
            if (indicator) {
                const isOnline = online_switches.has(parseInt(switchId))
                const isUpToDate = up_to_date_devices[parseInt(switchId)]
                let statusClass
                if (!isOnline) {
                    statusClass = 'status-indicator status-offline' // red
                } else if (isUpToDate) {
                    statusClass = 'status-indicator status-online' // green
                } else {
                    statusClass = 'status-indicator status-outdated' // orange/yellow
                }
                indicator.className = statusClass
            }
            const rssiIcon = element.querySelector(`.signal-icon-switch-${switchId}`)
            if (rssiIcon) {
                const rssi = devices_rssi[parseInt(switchId)]
                if (rssiIcon.dataset.rssi !== String(rssi)) {
                    rssiIcon.dataset.rssi = String(rssi)
                    rssiIcon.innerHTML = getRssiIcon(rssi)
                    rssiIcon.title = rssi !== undefined ? `RSSI: ${rssi} dBm` : 'RSSI: N/A'
                }
            }
            const pingSpan = element.querySelector(`.ping-time-switch-${switchId}`)
            if (pingSpan) {
                const ping = devices_ping_times[parseInt(switchId)]
                pingSpan.textContent = ping !== undefined ? `${ping} ms` : '-'
                pingSpan.title = ping !== undefined ? `Ping: ${ping} ms` : 'Ping: N/A'
            }
        }
    }

    // Update all relays
    for (let relayId in relays) {
        const element = document.getElementById(`relay-${relayId}`)
        if (element) {
            const indicator = element.querySelector('.status-indicator')
            if (indicator) {
                const isOnline = online_relays.has(parseInt(relayId))
                const isUpToDate = up_to_date_devices[parseInt(relayId)]
                let statusClass
                if (!isOnline) {
                    statusClass = 'status-indicator status-offline' // red
                } else if (isUpToDate) {
                    statusClass = 'status-indicator status-online' // green
                } else {
                    statusClass = 'status-indicator status-outdated' // orange/yellow
                }
                indicator.className = statusClass
            }
            const rssiIcon = element.querySelector(`.signal-icon-relay-${relayId}`)
            if (rssiIcon) {
                const rssi = devices_rssi[parseInt(relayId)]
                if (rssiIcon.dataset.rssi !== String(rssi)) {
                    rssiIcon.dataset.rssi = String(rssi)
                    rssiIcon.innerHTML = getRssiIcon(rssi)
                    rssiIcon.title = rssi !== undefined ? `RSSI: ${rssi} dBm` : 'RSSI: N/A'
                }
            }
            const pingSpanRelay = element.querySelector(`.ping-time-relay-${relayId}`)
            if (pingSpanRelay) {
                const ping = devices_ping_times[parseInt(relayId)]
                pingSpanRelay.textContent = ping !== undefined ? `${ping} ms` : '-'
                pingSpanRelay.title = ping !== undefined ? `Ping: ${ping} ms` : 'Ping: N/A'
            }
        }
    }
}

function createConnection(switchId, buttonId, relayId, outputId) {
    const sourceElement = document.getElementById(`switch-${switchId}-btn-${buttonId}`)
    const targetElement = document.getElementById(`relay-${relayId}-output-${outputId}`)

    if (!sourceElement || !targetElement) {
        console.error('Source or target element not found', { switchId, buttonId, relayId, outputId })
        return
    }

    // Check if switch has custom color
    let connectionColor = '#6366f1' // default blue
    if (switches[switchId] && switches[switchId].color) {
        connectionColor = switches[switchId].color
    }

    const conn = jsPlumbInstance.connect({
        source: sourceElement,
        target: targetElement,
        paintStyle: { stroke: connectionColor, strokeWidth: 3 },
        endpoint: ["Dot", { radius: 8 }]
    })

    if (conn) {
        // Store original paint style for hover
        conn._originalPaintStyle = { stroke: connectionColor, strokeWidth: 3 }

        // Add hover effect
        addConnectionHoverEffect(conn)

        if (!connections[switchId]) connections[switchId] = {}
        if (!connections[switchId][buttonId]) connections[switchId][buttonId] = []
        connections[switchId][buttonId].push({ relayId, outputId, connection: conn })

        // Update lookup map for fast highlighting
        const switchDeviceId = `switch-${switchId}`
        const relayDeviceId = `relay-${relayId}`

        if (!connectionLookupMap[switchDeviceId]) connectionLookupMap[switchDeviceId] = []
        if (!connectionLookupMap[relayDeviceId]) connectionLookupMap[relayDeviceId] = []

        connectionLookupMap[switchDeviceId].push(conn)
        connectionLookupMap[relayDeviceId].push(conn)
        if (isButtonHidden(switchId, buttonId) || hiddenDevices.has(switchDeviceId) || hiddenDevices.has(relayDeviceId)) {
            conn.setVisible(false)
        }
        if (!isLoadingConnections) {
            State.revealedAutoButtons.delete(`${switchId}-${buttonId}`)
            syncRelaySwitchButtons(switchId)
        }
    }
}

// Helper function to add both click and touch support
function addClickAndTouchHandler(element, handler) {
    let touchHandled = false
    let touchStartTime = 0
    let touchStartPos = null

    element.addEventListener('touchstart', (e) => {
        touchStartTime = Date.now()
        if (e.touches.length === 1) {
            touchStartPos = {
                x: e.touches[0].clientX,
                y: e.touches[0].clientY
            }
        }
    }, { passive: true })

    element.addEventListener('touchend', (e) => {
        const touchDuration = Date.now() - touchStartTime
        let wasTap = touchDuration < 300

        // Check if touch moved significantly
        if (touchStartPos && e.changedTouches.length > 0) {
            const touch = e.changedTouches[0]
            const dx = Math.abs(touch.clientX - touchStartPos.x)
            const dy = Math.abs(touch.clientY - touchStartPos.y)
            if (dx > 10 || dy > 10) {
                wasTap = false
            }
        }

        touchStartPos = null

        if (wasTap && !isCardDragging) {
            e.preventDefault()
            e.stopPropagation()
            touchHandled = true
            handler(e)
            setTimeout(() => { touchHandled = false }, 300)
        }
    }, { passive: false })

    element.addEventListener('click', (e) => {
        if (!touchHandled && !isCardDragging) {
            handler(e)
        }
    })
}

function changeSwitchState(relay_id, output_id) {
    if (!wsManager.isConnected()) {
        return
    }

    if (pendingClicks.has(`${relay_id}-${output_id}`)) {
        return
    }

    pendingClicks.add(`${relay_id}-${output_id}`)
    var newState = lights[`${relay_id}-${output_id}`] === 1 ? 0 : 1

    console.log('Changing state of', `${relay_id}-${output_id}`, 'to', newState)
    var msg = JSON.stringify({ "relay_id": relay_id, "output_id": output_id, "state": newState })
    console.log(msg)

    if (!wsManager.send(msg)) {
        pendingClicks.delete(`${relay_id}-${output_id}`)

    }

    setTimeout(function () {
        pendingClicks.delete(`${relay_id}-${output_id}`)
    }, 2000)
}

// ========== BLIND PAIR LINKING ==========

function startBlindLink(relayId, outputId) {
    if (State.blindLinkSource) {
        // Already in linking mode — clicking the same source cancels
        if (State.blindLinkSource.relayId === relayId && State.blindLinkSource.outputId === outputId) {
            cancelBlindLink()
            return
        }
        // Clicking a different unpaired output on the same relay completes the pair
        if (State.blindLinkSource.relayId === relayId) {
            completeBlindLink(relayId, outputId)
            return
        }
        cancelBlindLink()
    }

    State.blindLinkSource = { relayId, outputId }

    // Highlight the source output
    const sourceEl = document.getElementById(`relay-${relayId}-output-${outputId}`)
    if (sourceEl) sourceEl.classList.add('blind-linking-source')

    // Highlight available targets on the same relay (unpaired outputs, not the source)
    const relayEl = document.getElementById(`relay-${relayId}`)
    if (relayEl) {
        relayEl.querySelectorAll('.output-item').forEach(el => {
            if (el.id !== `relay-${relayId}-output-${outputId}` && !el.closest('.blind-pair-group')) {
                el.classList.add('blind-linking-target')
            }
        })
    }

    showToast('Click another output to link as roller blind (Escape to cancel)')
}

function cancelBlindLink() {
    if (!State.blindLinkSource) return
    const { relayId, outputId } = State.blindLinkSource
    State.blindLinkSource = null

    const sourceEl = document.getElementById(`relay-${relayId}-output-${outputId}`)
    if (sourceEl) sourceEl.classList.remove('blind-linking-source')

    const relayEl = document.getElementById(`relay-${relayId}`)
    if (relayEl) {
        relayEl.querySelectorAll('.blind-linking-target').forEach(el => el.classList.remove('blind-linking-target'))
    }
}

async function completeBlindLink(relayId, directionOutputId) {
    if (!State.blindLinkSource || State.blindLinkSource.relayId !== relayId) return

    const powerOutputId = State.blindLinkSource.outputId
    cancelBlindLink()

    const result = await postForm('/lights/add_blind_pair', {
        relay_id: relayId,
        output_id_power: powerOutputId,
        output_id_direction: directionOutputId
    }, false)

    if (result === null) {
        showToast('Failed to link blind pair', true)
        return
    }

    showToast('Roller blind pair linked')
    loadConfiguration()
}

async function swapBlindPair(relayId, currentPowerId, currentDirId) {
    const result = await postForm('/lights/add_blind_pair', {
        relay_id: relayId,
        output_id_power: currentDirId,
        output_id_direction: currentPowerId
    }, false)

    if (result === null) {
        showToast('Failed to swap blind pair roles', true)
        return
    }

    showToast('Blind pair roles swapped')
    loadConfiguration()
}

async function removeBlindPair(relayId, outputId) {
    const result = await postForm('/lights/remove_blind_pair', {
        relay_id: relayId,
        output_id: outputId
    }, false)

    if (result === null) {
        showToast('Failed to unlink blind pair', true)
        return
    }

    showToast('Roller blind pair unlinked')
    loadConfiguration()
}

// Cancel blind link mode on Escape key
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && State.blindLinkSource) {
        cancelBlindLink()
    }
})

function updateLightUI(relay_id, output_id, state) {
    var outputElement = document.getElementById(`relay-${relay_id}-output-${output_id}`)
    if (!outputElement) {
        console.warn('Output element not found:', `relay-${relay_id}-output-${output_id}`)
        return
    }

    var element = outputElement.querySelector('img')
    if (!element) return

    if (state === 1) {
        element.src = "/static/data/img/on.png"
        element.parentElement.classList.add('active')
    } else {
        element.src = "/static/data/img/off.png"
        element.parentElement.classList.remove('active')
    }
}

// ========== MODAL DIALOGS ==========

let activeModalShortcut = null

function unbindModalShortcuts() {
    if (activeModalShortcut && activeModalShortcut.handler) {
        document.removeEventListener('keydown', activeModalShortcut.handler)
    }
    activeModalShortcut = null
}

function bindModalShortcuts(modalId, onEnter) {
    unbindModalShortcuts()

    const handler = (e) => {
        const modal = document.getElementById(modalId)
        if (!modal || !modal.classList.contains('active')) {
            return
        }

        if (e.key === 'Escape') {
            e.preventDefault()
            closeModal(modalId)
            return
        }

        if (e.key === 'Enter') {
            const tag = (e.target && e.target.tagName ? e.target.tagName : '').toLowerCase()
            if (tag === 'textarea') {
                return
            }

            e.preventDefault()
            onEnter()
        }
    }

    activeModalShortcut = { modalId, handler }
    document.addEventListener('keydown', handler)
}

function showAddSwitchModal() {
    document.getElementById('addSwitchModal').classList.add('active')
    document.getElementById('switchId').value = ''
    document.getElementById('switchName').value = ''
    document.getElementById('switchButtons').value = '3'
    bindModalShortcuts('addSwitchModal', () => addSwitch())
}

function showAddRelayModal() {
    document.getElementById('addRelayModal').classList.add('active')
    document.getElementById('relayId').value = ''
    document.getElementById('relayName').value = ''
    bindModalShortcuts('addRelayModal', () => addRelay())
}

function closeModal(modalId) {
    document.getElementById(modalId).classList.remove('active')
    if (modalId === 'presenceModal') closePresenceModal()
    if (activeModalShortcut && activeModalShortcut.modalId === modalId) {
        unbindModalShortcuts()
    }
}

// ========== DEVICE CRUD OPERATIONS ==========

async function addSwitch() {
    const switchId = parseInt(document.getElementById('switchId').value)
    const switchName = document.getElementById('switchName').value
    const buttonCount = parseInt(document.getElementById('switchButtons').value)

    if (!switchId || !switchName) {
        alert('Please fill all fields')
        return
    }

    if (switches[switchId]) {
        alert('Switch ID already exists')
        return
    }

    const result = await postForm('/lights/add_switch', {
        switch_id: switchId,
        switch_name: switchName,
        buttons: buttonCount
    })

    if (result !== null) {
        const numSwitches = Object.keys(switches).length
        const x = 100 + (numSwitches % 3) * 350
        const y = 100 + Math.floor(numSwitches / 3) * 280
        createSwitch(switchId, switchName, buttonCount, x, y)
        closeModal('addSwitchModal')
    }
}

async function addRelay() {
    const relayId = parseInt(document.getElementById('relayId').value)
    const relayName = document.getElementById('relayName').value
    const outputsCount = parseInt(document.getElementById('relayOutputs').value) || 8

    if (!relayId || !relayName) {
        alert('Please fill all fields')
        return
    }

    if (relays[relayId]) {
        alert('Relay ID already exists')
        return
    }

    if (outputsCount !== 8 && outputsCount !== 16) {
        alert('Outputs must be either 8 or 16')
        return
    }

    const result = await postForm('/lights/add_relay', {
        relay_id: relayId,
        relay_name: relayName,
        outputs: outputsCount
    })

    if (result !== null) {
        const outputs = {}
        for (let i = 1; i <= outputsCount; i++) {
            outputs[String.fromCharCode(96 + i)] = `Output ${i} `
        }

        const numRelays = Object.keys(relays).length
        const x = 1200 + (numRelays % 3) * 350
        const y = 100 + Math.floor(numRelays / 3) * 450
        createRelay(relayId, relayName, outputs, x, y, outputsCount)
        closeModal('addRelayModal')
    }
}

async function deleteSwitch(switchId) {
    if (appSettings.confirmBeforeDelete && !confirm('Are you sure you want to delete this switch?')) return

    const result = await postForm('/lights/remove_switch', {
        switch_id: switchId
    })

    if (result !== null) {
        const element = document.getElementById(`switch-${switchId}`)
        if (element) {
            jsPlumbInstance.removeAllEndpoints(element)
            element.remove()
        }

        delete switches[switchId]
        delete connections[switchId]
        delete connectionLookupMap[`switch-${switchId}`]

        if (highlightedDevice === `switch-${switchId}`) {
            clearHighlights()
        }
    }
}

async function deleteRelay(relayId) {
    if (appSettings.confirmBeforeDelete && !confirm('Are you sure you want to delete this relay?')) return

    const result = await postForm('/lights/remove_relay', {
        relay_id: relayId
    })

    if (result !== null) {
        const element = document.getElementById(`relay-${relayId}`)
        if (element) {
            jsPlumbInstance.removeAllEndpoints(element)
            element.remove()
        }

        delete relays[relayId]
        delete connectionLookupMap[`relay-${relayId}`]
        for (const switchId of Object.keys(switches)) {
            for (const targets of Object.values(connections[switchId] || {})) {
                for (let i = targets.length - 1; i >= 0; i--) {
                    if (targets[i].relayId === relayId) targets.splice(i, 1)
                }
            }
            const key = `switch-${switchId}`
            connectionLookupMap[key] = (connectionLookupMap[key] || [])
                .filter(conn => !conn.targetId.startsWith(`relay-${relayId}-output-`))
            syncRelaySwitchButtons(switchId)
        }

        if (highlightedDevice === `relay-${relayId}`) {
            clearHighlights()
        }
    }
}

function editDeviceName(type, id) {
    currentEditTarget = { type, id }
    const currentName = type === 'switch' ? switches[id].name : relays[id].name
    document.getElementById('editNameInput').value = currentName
    document.getElementById('editNameModal').classList.add('active')
    document.getElementById('editAutoOffGroup').style.display = 'none'
    document.getElementById('editButtonNumber').disabled = type === 'switch'
        && (Boolean(State.zigbeeDevices[id]) || id in State.presenceSensors)

    if (type === 'switch') {
        document.getElementById('editButtonNumber').style.display = 'block'
        document.getElementById('editButtonNumber').value = switches[id].buttonCount
    } else if (type === 'relay') {
        document.getElementById('editButtonNumber').style.display = 'block'
        document.getElementById('editButtonNumber').value = relays[id].outputsCount || 8
    }

    bindModalShortcuts('editNameModal', () => saveNameEdit())
}

function editOutputName(relayId, outputId) {
    currentEditTarget = { type: 'output', relayId, outputId }
    const outputs = relays[relayId].outputs
    let currentName = outputs[outputId] || outputs[outputId] || `Output ${outputId.charCodeAt(0) - 96} `
    let currentAutoOffSeconds = 0
    if (Array.isArray(currentName)) {
        currentAutoOffSeconds = Number(currentName[3] || 0)
        currentName = currentName[0]
    }
    document.getElementById('editNameInput').value = currentName
    document.getElementById('editAutoOffSeconds').value = currentAutoOffSeconds
    document.getElementById('editAutoOffGroup').style.display = 'block'
    document.getElementById('editButtonNumber').style.display = 'none'
    document.getElementById('editNameModal').classList.add('active')

    bindModalShortcuts('editNameModal', () => saveNameEdit())
}

async function saveNameEdit() {
    const newName = document.getElementById('editNameInput').value
    if (!newName) {
        alert('Name cannot be empty')
        return
    }

    if (currentEditTarget.type === 'output') {
        const autoOffSeconds = normalizeAutoOffSeconds(document.getElementById('editAutoOffSeconds').value || '0')
        const success = await saveOutputConfig(
            currentEditTarget.relayId,
            currentEditTarget.outputId,
            newName,
            autoOffSeconds,
            false
        )

        if (!success) {
            return
        }
    } else if (currentEditTarget.type === 'switch') {
        // Rename switch
        const buttonCount = parseInt(document.getElementById('editButtonNumber').value)
        const result = await postForm('/lights/rename_switch', {
            switch_id: currentEditTarget.id,
            switch_name: newName,
            buttons: buttonCount
        })

        if (result !== null) {
            switches[currentEditTarget.id].name = newName
            const nameElement = document.querySelector(`#switch-${currentEditTarget.id} .device-name`)
            if (nameElement) nameElement.textContent = newName
        }

        document.getElementById('editButtonNumber').style.display = 'none'
    } else if (currentEditTarget.type === 'relay') {
        // Rename relay
        const outputsCount = parseInt(document.getElementById('editButtonNumber').value) || relays[currentEditTarget.id].outputsCount || 8

        if (outputsCount !== 8 && outputsCount !== 16) {
            alert('Outputs must be either 8 or 16')
            return
        }

        const result = await postForm('/lights/rename_relay', {
            relay_id: currentEditTarget.id,
            relay_name: newName,
            outputs: outputsCount
        })

        if (result !== null) {
            relays[currentEditTarget.id].name = newName
            const nameElement = document.querySelector(`#relay-${currentEditTarget.id} .device-name`)
            if (nameElement) nameElement.textContent = newName
        }

        document.getElementById('editButtonNumber').style.display = 'none'
    }

    closeModal('editNameModal')
    document.getElementById('editAutoOffGroup').style.display = 'none'
    window.MeshView?.refresh()
}

function showToast(message, isError = false) {
    if (!appSettings.showToastNotifications && !isError) {
        return
    }

    const toast = document.getElementById('rcm-toast')
    if (!toast) return
    toast.textContent = message
    toast.className = 'rcm-toast' + (isError ? ' rcm-toast-error' : ' rcm-toast-success')
    toast.classList.add('rcm-toast-visible')
    clearTimeout(toast._hideTimer)
    toast._hideTimer = setTimeout(() => {
        toast.classList.remove('rcm-toast-visible')
    }, 3500)
}

function uploadFirmware(deviceType) {
    const input = document.getElementById('firmwareFileInput')
    input.value = ''
    const handler = async () => {
        input.removeEventListener('change', handler)
        const file = input.files[0]
        if (!file) return
        showLoading()
        const formData = new FormData()
        formData.append('file', file)
        try {
            const res = await apiFetch(`/upload/${deviceType}`, {
                method: 'POST',
                body: formData,
                credentials: 'include'
            })
            if (res.ok) {
                showToast(`✅ ${deviceType} firmware uploaded successfully`)
            } else {
                showToast(`❌ Upload failed (status ${res.status})`, true)
            }
        } catch (err) {
            showToast(`⚠️ Error uploading: ${err.message}`, true)
        } finally {
            hideLoading()
        }
    }
    input.addEventListener('change', handler)
    input.click()
}

window.addEventListener('load', initJsPlumb)
