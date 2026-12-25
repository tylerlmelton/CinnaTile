// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// CinnaTile@tylerlmelton — Modern window tiling for Cinnamon 6.x
// Inspired by GNOME's Tiling Shell (domferr/tilingshell) and Windows 11 Snap Layouts.

const Clutter = imports.gi.Clutter;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const St = imports.gi.St;
const Main = imports.ui.main;
const Settings = imports.ui.settings;
const Signals = imports.signals;
const Util = imports.misc.util;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const _importLocal = (name) => Me ? Me.imports[name] : require('./' + name);

const Layouts = _importLocal('layouts');
const ThemeAccent = _importLocal('themeAccent');
const WindowTiler = _importLocal('windowTiler');
const TilePreview = _importLocal('tilePreview');
const TilingOverlay = _importLocal('tilingOverlay');
const SnapAssistant = _importLocal('snapAssistant');
const WindowSuggestions = _importLocal('windowSuggestions');
const LayoutEditor = _importLocal('layoutEditor');
const LayoutSwitcher = _importLocal('layoutSwitcher');
const MaximizeHoverPopup = _importLocal('maximizeHoverPopup');
const SmartResizer = _importLocal('smartResizer');

const DRAG_POLL_MS = 16; // ~60fps only during active window drag
const EDGE_SNAP_THRESHOLD = 14;
const CORNER_ZONE_SIZE = 120;
const DRAG_RESTORE_DISTANCE = 14;

let extensionMeta = null;
let extensionInstance = null;

function getCinnaTileBridge() {
    if (!globalThis.__cinnaTileBridge) {
        let bridge = {
            api: null,
            register(api) {
                this.api = api;
                this.emit('extension-changed', api);
                this.emit('state-changed');
            },
            unregister(api) {
                if (this.api === api) {
                    this.api = null;
                    this.emit('extension-changed', null);
                    this.emit('state-changed');
                }
            },
            notifyStateChanged() {
                this.emit('state-changed');
            }
        };
        Signals.addSignalMethods(bridge);
        globalThis.__cinnaTileBridge = bridge;
    }
    return globalThis.__cinnaTileBridge;
}

class CinnaTileExtension {
    constructor(metadata) {
        this._metadata = metadata;
        this._uuid = metadata.uuid;

        this._settings = null;
        this._muffinSettings = null;
        this._savedMuffinEdgeTiling = null;

        this._layouts = Layouts.getDefaultLayouts();
        this._monitorLayouts = {};

        // Drag state
        this._dragWindow = null;
        this._dragStartX = 0;
        this._dragStartY = 0;
        this._dragRestoredSize = false;
        this._dragPollId = 0;
        this._suggestionTimeoutId = 0;
        this._pendingEdgeTarget = null;
        this._lastPollX = null;
        this._lastPollY = null;
        this._lastPollMods = null;

        // Signals & keybindings
        this._grabBeginId = 0;
        this._grabEndId = 0;
        this._wsChangedId = 0;
        this._registeredHotkeys = [];
        this._bridgeApi = null;

        // Toast HUD
        this._toastActor = null;
        this._toastTimeoutId = 0;
        this._blurPreviewTimeoutId = 0;

        // Subsystems
        this._accentTracker = null;
        this._tiler = null;
        this._preview = null;
        this._tilingOverlay = null;
        this._snapAssistant = null;
        this._suggestions = null;
        this._editor = null;
        this._switcher = null;
        this._maximizeHover = null;
        this._smartResizer = null;
    }

    enable() {
        this._initSettings();
        this._loadLayoutsFromSettings();

        this._accentTracker = new ThemeAccent.ThemeAccentTracker(() => this._notifyBridge());
        this._tiler = new WindowTiler.WindowTiler(() => this._getConfig());
        this._preview = new TilePreview.TilePreviewOverlay(() => this._getConfig());
        this._tilingOverlay = new TilingOverlay.TilingOverlay(
            () => this._getConfig(),
            this._tiler,
            this._preview
        );
        this._snapAssistant = new SnapAssistant.SnapAssistant(
            () => this._getConfig(),
            () => this._layouts,
            (monIdx) => this._getActiveLayoutId(monIdx),
            this._tiler,
            this._preview
        );
        this._suggestions = new WindowSuggestions.WindowSuggestions(
            () => this._getConfig(),
            this._tiler
        );
        this._editor = new LayoutEditor.LayoutEditor(
            () => this._getConfig(),
            () => this._layouts,
            (monIdx) => this._getActiveLayoutId(monIdx),
            (newLayouts, activeId, monIdx) => this._onEditorSave(newLayouts, activeId, monIdx),
            this._tiler
        );
        this._switcher = new LayoutSwitcher.LayoutSwitcher(
            () => this._getConfig(),
            () => this._layouts,
            (monIdx) => this._getActiveLayoutId(monIdx),
            (layoutId, monIdx) => {
                this._setActiveLayoutId(monIdx, layoutId);
                let layout = this._getLayoutById(layoutId);
                if (layout)
                    this._showToast(`Layout: ${layout.name}`, monIdx);
            },
            (monIdx) => this.openLayoutEditor(monIdx),
            this._tiler
        );
        this._maximizeHover = new MaximizeHoverPopup.MaximizeHoverPopup({
            getConfig: () => this._getConfig(),
            getLayouts: () => this._layouts,
            getActiveLayoutId: (monIdx) => this._getActiveLayoutId(monIdx),
            setActiveLayout: (monIdx, layoutId) => this._setActiveLayoutId(monIdx, layoutId),
            isBusy: () => Boolean(
                this._dragWindow ||
                (this._smartResizer && this._smartResizer.isActive()) ||
                (this._editor && this._editor.isOpen()) ||
                (this._switcher && this._switcher.isOpen()) ||
                (this._suggestions && this._suggestions.isVisible())
            ),
            tiler: this._tiler,
            preview: this._preview,
            onAfterTile: (layout, monIdx, win) => this._scheduleWindowSuggestions(layout, monIdx, win),
            onOpenEditor: (monIdx) => this.openLayoutEditor(monIdx)
        });
        this._smartResizer = new SmartResizer.SmartResizer(
            () => this._getConfig(),
            this._tiler,
            (keyName, mods) => this._isModifierActive(keyName, mods)
        );

        this._syncNativeTilingOverride();

        this._grabBeginId = global.display.connect('grab-op-begin',
            (display, arg1, arg2, arg3) => this._onGrabOpBegin(display, arg1, arg2, arg3));
        this._grabEndId = global.display.connect('grab-op-end',
            (display, arg1, arg2, arg3) => this._onGrabOpEnd(display, arg1, arg2, arg3));
        this._wsChangedId = global.workspace_manager.connect('active-workspace-changed',
            () => this._notifyBridge());

        this._registerAllHotkeys();
        this._registerBridge();

        global.log(`[${this._uuid}] v${this._metadata.version || '1.1.1'} enabled`);
    }

    disable() {
        this._unregisterBridge();
        this._stopDragTracking();

        if (this._suggestionTimeoutId > 0) {
            GLib.source_remove(this._suggestionTimeoutId);
            this._suggestionTimeoutId = 0;
        }
        if (this._blurPreviewTimeoutId > 0) {
            GLib.source_remove(this._blurPreviewTimeoutId);
            this._blurPreviewTimeoutId = 0;
        }
        this._hideToast();

        if (this._grabBeginId > 0) {
            global.display.disconnect(this._grabBeginId);
            this._grabBeginId = 0;
        }
        if (this._grabEndId > 0) {
            global.display.disconnect(this._grabEndId);
            this._grabEndId = 0;
        }
        if (this._wsChangedId > 0) {
            global.workspace_manager.disconnect(this._wsChangedId);
            this._wsChangedId = 0;
        }

        this._unregisterAllHotkeys();
        this._restoreNativeTilingOverride();

        if (this._smartResizer) { this._smartResizer.destroy(); this._smartResizer = null; }
        if (this._maximizeHover) { this._maximizeHover.destroy(); this._maximizeHover = null; }
        if (this._editor) { this._editor.destroy(); this._editor = null; }
        if (this._switcher) { this._switcher.destroy(); this._switcher = null; }
        if (this._suggestions) { this._suggestions.destroy(); this._suggestions = null; }
        if (this._snapAssistant) { this._snapAssistant.destroy(); this._snapAssistant = null; }
        if (this._tilingOverlay) { this._tilingOverlay.destroy(); this._tilingOverlay = null; }
        if (this._preview) { this._preview.destroy(); this._preview = null; }
        if (this._tiler) { this._tiler.destroy(); this._tiler = null; }
        if (this._accentTracker) { this._accentTracker.destroy(); this._accentTracker = null; }

        if (this._settings) {
            this._settings.finalize();
            this._settings = null;
        }

        global.log(`[${this._uuid}] Disabled`);
    }

    // -------------------------------------------------------------------------
    // Settings & Persistence
    // -------------------------------------------------------------------------

    _initSettings() {
        this._settings = new Settings.ExtensionSettings(this, this._uuid);

        this._settings.bind('enable-snap-assistant', 'enableSnapAssistant');
        this._settings.bind('snap-assistant-threshold', 'snapAssistantThreshold');
        this._settings.bind('enable-maximize-hover', 'enableMaximizeHover');
        this._settings.bind('maximize-hover-delay', 'maximizeHoverDelay');
        this._settings.bind('enable-tiling-overlay', 'enableTilingOverlay');
        this._settings.bind('activation-key', 'activationKey');
        this._settings.bind('span-multiple-tiles-key', 'spanMultipleTilesKey');
        this._settings.bind('enable-edge-tiling', 'enableEdgeTiling');
        this._settings.bind('override-native-tiling', 'overrideNativeTiling', () => this._syncNativeTilingOverride());
        this._settings.bind('restore-window-size-on-drag', 'restoreWindowSizeOnDrag');
        this._settings.bind('enable-resize-complementing', 'enableResizeComplementing');
        this._settings.bind('resize-complementing-skip-key', 'resizeComplementingSkipKey');
        this._settings.bind('enable-window-suggestions', 'enableWindowSuggestions');
        this._settings.bind('snap-assistant-activates-layout', 'snapAssistantActivatesLayout');
        this._settings.bind('per-workspace-layouts', 'perWorkspaceLayouts', () => this._notifyBridge());

        this._settings.bind('inner-gap', 'innerGap');
        this._settings.bind('outer-gap', 'outerGap');
        this._settings.bind('smart-gaps', 'smartGaps');
        this._settings.bind('enable-animations', 'enableAnimations');
        this._settings.bind('follow-theme-accent', 'followThemeAccent', () => this._notifyBridge());
        this._settings.bind('highlight-color', 'highlightColor', () => this._notifyBridge());
        this._settings.bind('border-color', 'borderColor', () => this._notifyBridge());
        this._settings.bind('border-radius', 'borderRadius');
        this._settings.bind('overlay-blur', 'overlayBlur', () => this._onOverlayBlurChanged());
        this._settings.bind('show-tile-numbers', 'showTileNumbers');

        this._settings.bind('active-layout-id', 'activeLayoutId');
        this._settings.bind('layouts-json', 'layoutsJson', () => this._loadLayoutsFromSettings());
        this._settings.bind('monitor-layouts-json', 'monitorLayoutsJson', () => this._loadMonitorLayouts());

        let kbKeys = [
            ['kb-snap-left', 'kbSnapLeft'],
            ['kb-snap-right', 'kbSnapRight'],
            ['kb-snap-up', 'kbSnapUp'],
            ['kb-snap-down', 'kbSnapDown'],
            ['kb-untile', 'kbUntile'],
            ['kb-center', 'kbCenter'],
            ['kb-span-left', 'kbSpanLeft'],
            ['kb-span-right', 'kbSpanRight'],
            ['kb-span-up', 'kbSpanUp'],
            ['kb-span-down', 'kbSpanDown'],
            ['kb-tile-1', 'kbTile1'],
            ['kb-tile-2', 'kbTile2'],
            ['kb-tile-3', 'kbTile3'],
            ['kb-tile-4', 'kbTile4'],
            ['kb-tile-5', 'kbTile5'],
            ['kb-tile-6', 'kbTile6'],
            ['kb-cycle-layout', 'kbCycleLayout'],
            ['kb-layout-switcher', 'kbLayoutSwitcher'],
            ['kb-layout-editor', 'kbLayoutEditor']
        ];

        for (let [key, prop] of kbKeys) {
            this._settings.bind(key, prop, () => this._registerAllHotkeys());
        }
    }

    _getConfig() {
        let accent = this._accentTracker
            ? this._accentTracker.getPalette(this.followThemeAccent, this.highlightColor, this.borderColor)
            : {
                fill: this.highlightColor,
                fillSoft: 'rgba(53, 132, 228, 0.16)',
                fillHover: 'rgba(53, 132, 228, 0.24)',
                fillStrong: 'rgba(53, 132, 228, 0.90)',
                border: this.borderColor,
                borderSoft: 'rgba(53, 132, 228, 0.72)',
                borderBright: this.borderColor,
                glow: this.borderColor,
                solid: this.borderColor,
                fgOnAccent: '#ffffff'
            };

        let theme = this._accentTracker ? this._accentTracker.getSurfacePalette() : null;

        return {
            enableSnapAssistant: this.enableSnapAssistant,
            snapAssistantThreshold: this.snapAssistantThreshold,
            enableMaximizeHover: this.enableMaximizeHover,
            maximizeHoverDelay: this.maximizeHoverDelay,
            enableTilingOverlay: this.enableTilingOverlay,
            activationKey: this.activationKey,
            spanMultipleTilesKey: this.spanMultipleTilesKey,
            enableEdgeTiling: this.enableEdgeTiling,
            restoreWindowSizeOnDrag: this.restoreWindowSizeOnDrag,
            enableResizeComplementing: this.enableResizeComplementing,
            resizeComplementingSkipKey: this.resizeComplementingSkipKey,
            enableWindowSuggestions: this.enableWindowSuggestions,
            snapAssistantActivatesLayout: this.snapAssistantActivatesLayout,
            perWorkspaceLayouts: this.perWorkspaceLayouts,
            innerGap: this.innerGap,
            outerGap: this.outerGap,
            smartGaps: this.smartGaps,
            enableAnimations: this.enableAnimations,
            followThemeAccent: this.followThemeAccent,
            highlightColor: accent.fill,
            borderColor: accent.border,
            accent: accent,
            theme: theme,
            borderRadius: this.borderRadius,
            overlayBlur: this.overlayBlur,
            showTileNumbers: this.showTileNumbers
        };
    }

    _loadLayoutsFromSettings() {
        this._layouts = Layouts.parseLayoutsJson(this.layoutsJson);
        this._loadMonitorLayouts();
        this._notifyBridge();
    }

    _loadMonitorLayouts() {
        try {
            let parsed = JSON.parse(this.monitorLayoutsJson || '{}');
            this._monitorLayouts = (parsed && typeof parsed === 'object') ? parsed : {};
        } catch (_e) {
            this._monitorLayouts = {};
        }
        this._notifyBridge();
    }

    _saveLayoutsToSettings() {
        this.layoutsJson = JSON.stringify(this._layouts);
    }

    _saveMonitorLayoutsToSettings() {
        this.monitorLayoutsJson = JSON.stringify(this._monitorLayouts);
    }

    _getMonitorScopeKey(monitorIndex) {
        if (this.perWorkspaceLayouts) {
            let wsIdx = global.workspace_manager.get_active_workspace_index();
            return `ws${wsIdx}:mon${monitorIndex}`;
        }
        return `mon${monitorIndex}`;
    }

    _getActiveLayoutId(monitorIndex) {
        let key = this._getMonitorScopeKey(monitorIndex);
        let id = this._monitorLayouts[key] || this.activeLayoutId;
        if (this._layouts.some(l => l.id === id))
            return id;
        return this._layouts[0].id;
    }

    _setActiveLayoutId(monitorIndex, layoutId) {
        if (!this._layouts.some(l => l.id === layoutId))
            return;
        let key = this._getMonitorScopeKey(monitorIndex);
        this._monitorLayouts[key] = layoutId;
        this.activeLayoutId = layoutId;
        this._saveMonitorLayoutsToSettings();
        this._notifyBridge();
    }

    // -------------------------------------------------------------------------
    // Companion Applet Bridge
    // -------------------------------------------------------------------------

    _registerBridge() {
        let self = this;
        this._bridgeApi = {
            uuid: this._uuid,
            getLayouts() {
                return Layouts.cloneLayouts(self._layouts);
            },
            getActiveLayoutId(monitorIndex) {
                return self._getActiveLayoutId(monitorIndex || 0);
            },
            getActiveLayout(monitorIndex) {
                return Layouts.cloneLayouts([self._getActiveLayoutForMonitor(monitorIndex || 0)])[0];
            },
            setActiveLayout(monitorIndex, layoutId, showToast = false) {
                let monIdx = monitorIndex || 0;
                self._setActiveLayoutId(monIdx, layoutId);
                if (showToast) {
                    let layout = self._getLayoutById(layoutId);
                    if (layout)
                        self._showToast(`Layout: ${layout.name}`, monIdx);
                }
            },
            getAccent() {
                return self._getConfig().accent;
            },
            openLayoutEditor(monitorIndex) {
                self.openLayoutEditor(monitorIndex);
            },
            openLayoutSwitcher(monitorIndex) {
                self.openLayoutSwitcher(monitorIndex);
            },
            openSettings() {
                Util.spawnCommandLine(`xlet-settings extension ${self._uuid}`);
            }
        };
        getCinnaTileBridge().register(this._bridgeApi);
    }

    _unregisterBridge() {
        if (this._bridgeApi) {
            getCinnaTileBridge().unregister(this._bridgeApi);
            this._bridgeApi = null;
        }
    }

    _notifyBridge() {
        if (this._bridgeApi && globalThis.__cinnaTileBridge) {
            globalThis.__cinnaTileBridge.notifyStateChanged();
        }
    }

    _getLayoutById(id) {
        return this._layouts.find(l => l.id === id) || this._layouts[0];
    }

    _getActiveLayoutForMonitor(monitorIndex) {
        return this._getLayoutById(this._getActiveLayoutId(monitorIndex));
    }

    // -------------------------------------------------------------------------
    // Muffin Native Edge-Tiling Override
    // -------------------------------------------------------------------------

    _syncNativeTilingOverride() {
        try {
            if (!this._muffinSettings)
                this._muffinSettings = new Gio.Settings({ schema_id: 'org.cinnamon.muffin' });

            if (this.overrideNativeTiling) {
                if (this._savedMuffinEdgeTiling === null) {
                    this._savedMuffinEdgeTiling = this._muffinSettings.get_boolean('edge-tiling');
                }
                if (this._muffinSettings.get_boolean('edge-tiling')) {
                    this._muffinSettings.set_boolean('edge-tiling', false);
                }
            } else {
                this._restoreNativeTilingOverride();
            }
        } catch (e) {
            global.logWarning(`[${this._uuid}] Could not sync org.cinnamon.muffin edge-tiling: ${e.message}`);
        }
    }

    _restoreNativeTilingOverride() {
        try {
            if (this._muffinSettings && this._savedMuffinEdgeTiling !== null) {
                this._muffinSettings.set_boolean('edge-tiling', this._savedMuffinEdgeTiling);
                this._savedMuffinEdgeTiling = null;
            }
        } catch (e) {
            global.logWarning(`[${this._uuid}] Could not restore org.cinnamon.muffin edge-tiling: ${e.message}`);
        }
    }

    // -------------------------------------------------------------------------
    // Public Callbacks (Settings Buttons & Shortcuts)
    // -------------------------------------------------------------------------

    openLayoutEditor(monitorIndex) {
        if (this._suggestions) this._suggestions.hide();
        if (this._switcher) this._switcher.close();
        if (this._editor)
            this._editor.open(monitorIndex);
    }

    openLayoutSwitcher(monitorIndex) {
        if (this._suggestions) this._suggestions.hide();
        if (this._editor && this._editor.isOpen())
            return;
        if (this._switcher)
            this._switcher.open(monitorIndex);
    }

    resetLayouts() {
        this._layouts = Layouts.getDefaultLayouts();
        this._monitorLayouts = {};
        this.activeLayoutId = this._layouts[0].id;
        this._saveLayoutsToSettings();
        this._saveMonitorLayoutsToSettings();
        this._notifyBridge();
        let [px, py] = global.get_pointer();
        let monIdx = this._tiler ? this._tiler.getMonitorIndexAtPoint(px, py) : 0;
        this._showToast('Layouts reset to defaults', monIdx);
    }

    _onEditorSave(newLayouts, activeId, monitorIndex) {
        this._layouts = Layouts.validateLayouts(newLayouts);
        this._saveLayoutsToSettings();
        if (activeId && this._layouts.some(l => l.id === activeId)) {
            this._setActiveLayoutId(monitorIndex, activeId);
        }
        this._notifyBridge();
        this._showToast('Layouts saved', monitorIndex);
    }

    // -------------------------------------------------------------------------
    // Modifier Helpers
    // -------------------------------------------------------------------------

    _isModifierActive(keyName, mods) {
        if (!keyName || keyName === 'none')
            return false;
        if (keyName === 'always')
            return true;
        switch (keyName) {
            case 'ctrl':
                return (mods & Clutter.ModifierType.CONTROL_MASK) !== 0;
            case 'alt':
                return (mods & Clutter.ModifierType.MOD1_MASK) !== 0;
            case 'shift':
                return (mods & Clutter.ModifierType.SHIFT_MASK) !== 0;
            case 'super':
                return (mods & Clutter.ModifierType.MOD4_MASK) !== 0;
            case 'rightclick':
                return (mods & Clutter.ModifierType.BUTTON3_MASK) !== 0;
            default:
                return false;
        }
    }

    // -------------------------------------------------------------------------
    // Window Drag Tracking (Snap Assistant + Zone Overlay + Edge Tiling)
    // -------------------------------------------------------------------------

    _onGrabOpBegin(_display, arg1, arg2, arg3) {
        // Support both Muffin 5.4+/6.x (display, window, op) and legacy (display, screen, window, op)
        let metaWindow = (arg1 instanceof Meta.Window) ? arg1 : arg2;
        let op = (arg1 instanceof Meta.Window) ? arg2 : arg3;

        // Check for tiled window edge/corner resize first
        if (this._smartResizer && this._smartResizer.onGrabBegin(metaWindow, op)) {
            if (this._maximizeHover && this._maximizeHover.isOpen())
                this._maximizeHover.hide();
            if (this._suggestions && this._suggestions.isVisible())
                this._suggestions.hide();
            return;
        }

        let isMove = (op === Meta.GrabOp.MOVING) ||
            (Meta.GrabOp.MOVING_UNCONSTRAINED !== undefined && op === Meta.GrabOp.MOVING_UNCONSTRAINED);

        if (!isMove || !this._tiler.isTileable(metaWindow))
            return;

        // Dismiss any active popups when starting a new drag
        if (this._maximizeHover && this._maximizeHover.isOpen())
            this._maximizeHover.hide();
        if (this._suggestions && this._suggestions.isVisible())
            this._suggestions.hide();

        this._stopDragTracking();

        this._dragWindow = metaWindow;
        let [px, py] = global.get_pointer();
        this._dragStartX = px;
        this._dragStartY = py;
        this._dragRestoredSize = false;
        this._pendingEdgeTarget = null;
        this._lastPollX = null;
        this._lastPollY = null;
        this._lastPollMods = null;

        // Save original floating geometry before tiling if not already saved
        if (!this._tiler.getTiledState(metaWindow)) {
            this._tiler.saveOriginalRectIfNeeded(metaWindow);
        }

        this._dragPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, DRAG_POLL_MS, () => {
            return this._onDragPollTick();
        });
    }

    _onDragPollTick() {
        if (!this._dragWindow) {
            this._dragPollId = 0;
            return GLib.SOURCE_REMOVE;
        }

        let [px, py, mods] = global.get_pointer();

        if (px === this._lastPollX && py === this._lastPollY && mods === this._lastPollMods) {
            return GLib.SOURCE_CONTINUE;
        }
        this._lastPollX = px;
        this._lastPollY = py;
        this._lastPollMods = mods;

        // Restore pre-tiled floating window size once the user pulls the window away
        if (this.restoreWindowSizeOnDrag && !this._dragRestoredSize &&
            this._tiler.getTiledState(this._dragWindow)) {
            let movedDist = Math.hypot(px - this._dragStartX, py - this._dragStartY);
            if (movedDist >= DRAG_RESTORE_DISTANCE) {
                this._dragRestoredSize = true;
                this._tiler.restoreWindowSize(this._dragWindow, true);
            }
        }

        let monIdx = this._tiler.getMonitorIndexAtPoint(px, py);
        let wa = this._tiler.getWorkArea(monIdx);
        let spanHeld = this._isModifierActive(this.spanMultipleTilesKey, mods);
        let overlayTrigger = this.enableTilingOverlay && this._isModifierActive(this.activationKey, mods);

        // 1. Top-edge Snap Assistant has highest priority when triggered or currently hovered
        if (this.enableSnapAssistant &&
            this._snapAssistant.isPointInTriggerOrBar(px, py, monIdx, wa, this.snapAssistantThreshold)) {
            this._tilingOverlay.hide();
            this._snapAssistant.show(monIdx, wa);
            let snapSel = this._snapAssistant.updatePointer(px, py, spanHeld);

            if (snapSel) {
                this._pendingEdgeTarget = null;
            } else {
                // At the top edge without selecting a Snap Assistant tile -> preview & maximize on drop
                let topTrigger = Math.max(EDGE_SNAP_THRESHOLD, this.snapAssistantThreshold || 24);
                if (py <= wa.y + topTrigger) {
                    this._pendingEdgeTarget = {
                        monitorIndex: monIdx,
                        normRect: { x: 0.0, y: 0.0, width: 1.0, height: 1.0 },
                        pixelRect: wa,
                        maximize: true
                    };
                    this._preview.show(wa, this._snapAssistant.actor);
                } else {
                    this._pendingEdgeTarget = null;
                    this._preview.hide();
                }
            }
            return GLib.SOURCE_CONTINUE;
        } else if (this._snapAssistant.isVisible()) {
            this._snapAssistant.hide();
        }

        // 2. Full-monitor Tiling Zone Overlay (hold Ctrl / Alt / Shift / Always)
        if (overlayTrigger) {
            this._pendingEdgeTarget = null;
            let layout = this._getActiveLayoutForMonitor(monIdx);
            this._tilingOverlay.show(monIdx, layout);
            this._tilingOverlay.updatePointer(px, py, spanHeld);
            return GLib.SOURCE_CONTINUE;
        } else if (this._tilingOverlay.isVisible()) {
            this._tilingOverlay.hide();
        }

        // 3. Screen-edge & corner tiling fallback
        if (this.enableEdgeTiling) {
            let edgeTarget = this._detectEdgeTarget(px, py, monIdx);
            if (edgeTarget) {
                this._pendingEdgeTarget = edgeTarget;
                this._preview.show(edgeTarget.pixelRect);
                return GLib.SOURCE_CONTINUE;
            }
        }

        this._pendingEdgeTarget = null;
        this._preview.hide();
        return GLib.SOURCE_CONTINUE;
    }

    _detectEdgeTarget(px, py, monitorIndex) {
        let wa = this._tiler.getWorkArea(monitorIndex);
        let nearLeft = px <= wa.x + EDGE_SNAP_THRESHOLD;
        let nearRight = px >= wa.x + wa.width - EDGE_SNAP_THRESHOLD;
        let nearTop = py <= wa.y + EDGE_SNAP_THRESHOLD;
        let nearBottom = py >= wa.y + wa.height - EDGE_SNAP_THRESHOLD;

        let inTopBand = py <= wa.y + CORNER_ZONE_SIZE;
        let inBottomBand = py >= wa.y + wa.height - CORNER_ZONE_SIZE;
        let inLeftBand = px <= wa.x + CORNER_ZONE_SIZE;
        let inRightBand = px >= wa.x + wa.width - CORNER_ZONE_SIZE;

        let normRect = null;
        let maximize = false;

        if ((nearLeft && inTopBand) || (nearTop && inLeftBand)) {
            normRect = { x: 0.0, y: 0.0, width: 0.5, height: 0.5 };
        } else if ((nearLeft && inBottomBand) || (nearBottom && inLeftBand)) {
            normRect = { x: 0.0, y: 0.5, width: 0.5, height: 0.5 };
        } else if ((nearRight && inTopBand) || (nearTop && inRightBand)) {
            normRect = { x: 0.5, y: 0.0, width: 0.5, height: 0.5 };
        } else if ((nearRight && inBottomBand) || (nearBottom && inRightBand)) {
            normRect = { x: 0.5, y: 0.5, width: 0.5, height: 0.5 };
        } else if (nearLeft) {
            normRect = { x: 0.0, y: 0.0, width: 0.5, height: 1.0 };
        } else if (nearRight) {
            normRect = { x: 0.5, y: 0.0, width: 0.5, height: 1.0 };
        } else if (nearTop && !this.enableSnapAssistant) {
            return {
                monitorIndex,
                normRect: { x: 0.0, y: 0.0, width: 1.0, height: 1.0 },
                pixelRect: wa,
                maximize: true
            };
        }

        if (!normRect)
            return null;

        let cfg = this._getConfig();
        let pixelRect = Layouts.computeTilePixelRect(
            normRect, wa, cfg.innerGap, cfg.outerGap, cfg.smartGaps
        );
        return { monitorIndex, normRect, pixelRect, maximize };
    }

    _onGrabOpEnd(_display, arg1, arg2, arg3) {
        let metaWindow = (arg1 instanceof Meta.Window) ? arg1 : arg2;

        if (this._smartResizer && this._smartResizer.isActive()) {
            this._smartResizer.onGrabEnd(metaWindow);
            return;
        }

        if (!this._dragWindow)
            return;

        let targetWindow = this._dragWindow;
        if (metaWindow && metaWindow !== targetWindow)
            return;

        // Capture active selection BEFORE hiding overlays
        let snapSel = this._snapAssistant.isVisible() ? this._snapAssistant.getSelection() : null;
        let overlaySel = this._tilingOverlay.isVisible() ? this._tilingOverlay.getSelection() : null;
        let edgeTarget = this._pendingEdgeTarget;

        this._stopDragTracking();

        if (snapSel) {
            if (this.snapAssistantActivatesLayout && snapSel.layout) {
                this._setActiveLayoutId(snapSel.monitorIndex, snapSel.layout.id);
            }
            this._tiler.tileWindowToTiles(
                targetWindow, snapSel.layout, snapSel.tileIndices, snapSel.monitorIndex
            );
            this._scheduleWindowSuggestions(snapSel.layout, snapSel.monitorIndex, targetWindow);
        } else if (overlaySel) {
            this._tiler.tileWindowToTiles(
                targetWindow, overlaySel.layout, overlaySel.tileIndices, overlaySel.monitorIndex
            );
            this._scheduleWindowSuggestions(overlaySel.layout, overlaySel.monitorIndex, targetWindow);
        } else if (edgeTarget) {
            if (edgeTarget.maximize) {
                let wa = this._tiler.getWorkArea(edgeTarget.monitorIndex);
                if (targetWindow.get_monitor() !== edgeTarget.monitorIndex) {
                    targetWindow.move_frame(true, wa.x + 24, wa.y + 24);
                }
                targetWindow.maximize(Meta.MaximizeFlags.BOTH);
                this._tiler.clearTiledState(targetWindow);
            } else {
                this._tiler.tileWindowToNormRect(
                    targetWindow, edgeTarget.normRect, edgeTarget.monitorIndex, null
                );
            }
        }
    }

    _stopDragTracking() {
        if (this._dragPollId > 0) {
            GLib.source_remove(this._dragPollId);
            this._dragPollId = 0;
        }
        this._dragWindow = null;
        this._pendingEdgeTarget = null;
        this._lastPollX = null;
        this._lastPollY = null;
        this._lastPollMods = null;
        if (this._snapAssistant) this._snapAssistant.hide();
        if (this._tilingOverlay) this._tilingOverlay.hide();
        if (this._preview) this._preview.hide();
    }

    _scheduleWindowSuggestions(layout, monitorIndex, snappedWindow) {
        if (!this.enableWindowSuggestions || !layout || layout.tiles.length < 2)
            return;

        if (this._suggestionTimeoutId > 0) {
            GLib.source_remove(this._suggestionTimeoutId);
            this._suggestionTimeoutId = 0;
        }

        this._suggestionTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 140, () => {
            this._suggestionTimeoutId = 0;
            if (this._suggestions && !this._dragWindow) {
                this._suggestions.showForLayout(layout, monitorIndex, snappedWindow);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // -------------------------------------------------------------------------
    // Keyboard Shortcuts
    // -------------------------------------------------------------------------

    _registerAllHotkeys() {
        this._unregisterAllHotkeys();

        let bindings = [
            ['cinnatile-snap-left', this.kbSnapLeft, () => this._kbSnapDirection('left')],
            ['cinnatile-snap-right', this.kbSnapRight, () => this._kbSnapDirection('right')],
            ['cinnatile-snap-up', this.kbSnapUp, () => this._kbSnapDirection('up')],
            ['cinnatile-snap-down', this.kbSnapDown, () => this._kbSnapDirection('down')],

            ['cinnatile-span-left', this.kbSpanLeft, () => this._kbSpanDirection('left')],
            ['cinnatile-span-right', this.kbSpanRight, () => this._kbSpanDirection('right')],
            ['cinnatile-span-up', this.kbSpanUp, () => this._kbSpanDirection('up')],
            ['cinnatile-span-down', this.kbSpanDown, () => this._kbSpanDirection('down')],

            ['cinnatile-untile', this.kbUntile, () => this._kbUntile()],
            ['cinnatile-center', this.kbCenter, () => this._kbCenter()],

            ['cinnatile-tile-1', this.kbTile1, () => this._kbSnapToIndex(0)],
            ['cinnatile-tile-2', this.kbTile2, () => this._kbSnapToIndex(1)],
            ['cinnatile-tile-3', this.kbTile3, () => this._kbSnapToIndex(2)],
            ['cinnatile-tile-4', this.kbTile4, () => this._kbSnapToIndex(3)],
            ['cinnatile-tile-5', this.kbTile5, () => this._kbSnapToIndex(4)],
            ['cinnatile-tile-6', this.kbTile6, () => this._kbSnapToIndex(5)],

            ['cinnatile-cycle-layout', this.kbCycleLayout, () => this._kbCycleLayout()],
            ['cinnatile-layout-switcher', this.kbLayoutSwitcher, () => this.openLayoutSwitcher()],
            ['cinnatile-layout-editor', this.kbLayoutEditor, () => this.openLayoutEditor()]
        ];

        for (let [name, accel, cb] of bindings) {
            if (accel && typeof accel === 'string' && accel.trim().length > 0) {
                Main.keybindingManager.addHotKey(name, accel, cb);
                this._registeredHotkeys.push(name);
            }
        }
    }

    _unregisterAllHotkeys() {
        for (let name of this._registeredHotkeys) {
            try {
                Main.keybindingManager.removeHotKey(name);
            } catch (_e) {
                // ignore
            }
        }
        this._registeredHotkeys = [];
    }

    _getFocusedTileableWindow() {
        let win = global.display.get_focus_window();
        if (!win || !this._tiler.isTileable(win))
            return null;
        return win;
    }

    _kbSnapDirection(direction) {
        let win = this._getFocusedTileableWindow();
        if (!win)
            return;

        let monIdx = win.get_monitor();
        let layout = this._getActiveLayoutForMonitor(monIdx);
        if (!layout || layout.tiles.length === 0)
            return;

        let state = this._tiler.getTiledState(win);
        if (state && state.monitorIndex === monIdx && state.layoutId === layout.id && state.normRect) {
            let nextIdx = Layouts.findNeighborTileIndex(layout, state.normRect, direction, state.tileIndices);
            if (nextIdx >= 0) {
                this._tiler.tileWindowToTiles(win, layout, [nextIdx], monIdx);
                return;
            }

            // Try jumping to an adjacent monitor in `direction` if multi-monitor
            let neighborMon = this._findNeighborMonitor(monIdx, direction);
            if (neighborMon >= 0) {
                let targetLayout = this._getActiveLayoutForMonitor(neighborMon);
                let opposite = { left: 'right', right: 'left', up: 'down', down: 'up' }[direction];
                let entryIdx = Layouts.findInitialTileIndexForDirection(targetLayout, opposite);
                if (entryIdx >= 0) {
                    this._tiler.tileWindowToTiles(win, targetLayout, [entryIdx], neighborMon);
                }
            }
            return;
        }

        let startIdx = Layouts.findInitialTileIndexForDirection(layout, direction);
        if (startIdx >= 0) {
            this._tiler.tileWindowToTiles(win, layout, [startIdx], monIdx);
        }
    }

    _kbSpanDirection(direction) {
        let win = this._getFocusedTileableWindow();
        if (!win)
            return;

        let monIdx = win.get_monitor();
        let layout = this._getActiveLayoutForMonitor(monIdx);
        if (!layout || layout.tiles.length === 0)
            return;

        let state = this._tiler.getTiledState(win);
        if (!state || state.monitorIndex !== monIdx || state.layoutId !== layout.id || !state.normRect) {
            // Not yet tiled in this layout: snap to initial tile in that direction first
            let initIdx = Layouts.findInitialTileIndexForDirection(layout, direction);
            if (initIdx >= 0)
                this._tiler.tileWindowToTiles(win, layout, [initIdx], monIdx);
            return;
        }

        let nextIdx = Layouts.findNeighborTileIndex(layout, state.normRect, direction, state.tileIndices);
        if (nextIdx < 0)
            return;

        let newIndices = state.tileIndices.slice();
        if (!newIndices.includes(nextIdx))
            newIndices.push(nextIdx);

        // Also include any tile enclosed by the expanded union bounding box
        let unionRect = Layouts.unionNormalizedRects(newIndices.map(i => layout.tiles[i]));
        let fullIndices = [];
        for (let i = 0; i < layout.tiles.length; i++) {
            let t = layout.tiles[i];
            let cx = t.x + t.width / 2;
            let cy = t.y + t.height / 2;
            if (cx >= unionRect.x - Layouts.EPS && cx <= unionRect.x + unionRect.width + Layouts.EPS &&
                cy >= unionRect.y - Layouts.EPS && cy <= unionRect.y + unionRect.height + Layouts.EPS) {
                fullIndices.push(i);
            }
        }

        this._tiler.tileWindowToTiles(win, layout, fullIndices.length > 0 ? fullIndices : newIndices, monIdx);
    }

    _kbSnapToIndex(tileIdx) {
        let win = this._getFocusedTileableWindow();
        if (!win)
            return;

        let monIdx = win.get_monitor();
        let layout = this._getActiveLayoutForMonitor(monIdx);
        if (!layout || tileIdx < 0 || tileIdx >= layout.tiles.length)
            return;

        this._tiler.tileWindowToTiles(win, layout, [tileIdx], monIdx);
    }

    _kbUntile() {
        let win = this._getFocusedTileableWindow();
        if (!win)
            return;
        this._tiler.restoreWindowSize(win, false);
    }

    _kbCenter() {
        let win = this._getFocusedTileableWindow();
        if (!win)
            return;
        this._tiler.centerWindow(win);
    }

    _kbCycleLayout() {
        let win = global.display.get_focus_window();
        let [px, py] = global.get_pointer();
        let monIdx = win ? win.get_monitor() : this._tiler.getMonitorIndexAtPoint(px, py);

        if (this._layouts.length === 0)
            return;

        let curId = this._getActiveLayoutId(monIdx);
        let curIdx = this._layouts.findIndex(l => l.id === curId);
        let nextIdx = (curIdx + 1) % this._layouts.length;
        let nextLayout = this._layouts[nextIdx];

        this._setActiveLayoutId(monIdx, nextLayout.id);
        this._showToast(`Layout: ${nextLayout.name}`, monIdx);
    }

    _findNeighborMonitor(monitorIndex, direction) {
        let monitors = Main.layoutManager.monitors;
        if (!monitors || monitors.length <= 1)
            return -1;

        let cur = monitors[monitorIndex];
        let curCx = cur.x + cur.width / 2;
        let curCy = cur.y + cur.height / 2;

        let bestIdx = -1;
        let bestDist = Infinity;

        for (let i = 0; i < monitors.length; i++) {
            if (i === monitorIndex) continue;
            let m = monitors[i];
            let mCx = m.x + m.width / 2;
            let mCy = m.y + m.height / 2;

            if (direction === 'left' && mCx >= curCx) continue;
            if (direction === 'right' && mCx <= curCx) continue;
            if (direction === 'up' && mCy >= curCy) continue;
            if (direction === 'down' && mCy <= curCy) continue;

            let dist = Math.hypot(mCx - curCx, mCy - curCy);
            if (dist < bestDist) {
                bestDist = dist;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    // -------------------------------------------------------------------------
    // Live Blur Preview (Settings Slider Feedback)
    // -------------------------------------------------------------------------

    _onOverlayBlurChanged() {
        if (!this._preview || !this._tiler || this._dragWindow)
            return;
        if ((this._editor && this._editor.isOpen()) ||
            (this._switcher && this._switcher.isOpen())) {
            return;
        }

        let monIdx = Main.layoutManager.currentMonitor
            ? Main.layoutManager.currentMonitor.index
            : Main.layoutManager.primaryIndex;
        let wa = this._tiler.getWorkArea(monIdx);
        let cfg = this._getConfig();

        let rect = null;
        let layout = this._getActiveLayoutForMonitor(monIdx);
        if (layout && layout.tiles && layout.tiles.length > 0) {
            rect = Layouts.computeTilePixelRect(
                layout.tiles[0], wa, cfg.innerGap, cfg.outerGap, cfg.smartGaps
            );
        } else {
            let halfW = Math.round((wa.width - cfg.outerGap * 2 - cfg.innerGap) / 2);
            rect = {
                x: wa.x + cfg.outerGap,
                y: wa.y + cfg.outerGap,
                width: Math.max(100, halfW),
                height: Math.max(100, wa.height - cfg.outerGap * 2)
            };
        }

        this._preview.show(rect);

        if (this._blurPreviewTimeoutId > 0) {
            GLib.source_remove(this._blurPreviewTimeoutId);
            this._blurPreviewTimeoutId = 0;
        }
        this._blurPreviewTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1600, () => {
            this._blurPreviewTimeoutId = 0;
            if (this._preview && !this._dragWindow)
                this._preview.hide();
            return GLib.SOURCE_REMOVE;
        });
    }

    // -------------------------------------------------------------------------
    // Lightweight Transient Toast OSD
    // -------------------------------------------------------------------------

    _showToast(message, monitorIndex) {
        this._hideToast();

        let wa = this._tiler ? this._tiler.getWorkArea(monitorIndex || 0) : Main.layoutManager.primaryMonitor;
        let theme = this._accentTracker ? this._accentTracker.getSurfacePalette() : null;
        this._toastActor = new St.Label({
            style_class: 'tc-toast',
            text: message,
            reactive: false
        });
        if (theme) {
            this._toastActor.set_style(
                `background-color: ${theme.surface}; ` +
                `color: ${theme.fg}; ` +
                `border: 1px solid ${theme.surfaceBorder}; ` +
                `box-shadow: ${theme.shadow};`
            );
        }
        Main.uiGroup.add_child(this._toastActor);

        let [, natW] = this._toastActor.get_preferred_width(-1);
        let [, natH] = this._toastActor.get_preferred_height(natW);
        this._toastActor.set_position(
            wa.x + Math.round((wa.width - natW) / 2),
            wa.y + wa.height - natH - 48
        );

        let animate = this.enableAnimations && Main.animations_enabled;
        if (animate) {
            this._toastActor.opacity = 0;
            this._toastActor.ease({
                opacity: 255,
                duration: 120,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD
            });
        }

        this._toastTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1400, () => {
            this._toastTimeoutId = 0;
            this._hideToast();
            return GLib.SOURCE_REMOVE;
        });
    }

    _hideToast() {
        if (this._toastTimeoutId > 0) {
            GLib.source_remove(this._toastTimeoutId);
            this._toastTimeoutId = 0;
        }
        if (this._toastActor) {
            this._toastActor.remove_all_transitions();
            if (this._toastActor.get_parent())
                this._toastActor.get_parent().remove_child(this._toastActor);
            this._toastActor.destroy();
            this._toastActor = null;
        }
    }
}

function init(metadata) {
    extensionMeta = metadata;
}

function enable() {
    extensionInstance = new CinnaTileExtension(extensionMeta);
    extensionInstance.enable();

    // Callbacks referenced by "button" items in settings-schema.json
    return {
        openLayoutEditor: function() {
            if (extensionInstance)
                extensionInstance.openLayoutEditor();
        },
        openLayoutSwitcher: function() {
            if (extensionInstance)
                extensionInstance.openLayoutSwitcher();
        },
        resetLayouts: function() {
            if (extensionInstance)
                extensionInstance.resetLayouts();
        }
    };
}

function disable() {
    if (extensionInstance) {
        extensionInstance.disable();
        extensionInstance = null;
    }
}
