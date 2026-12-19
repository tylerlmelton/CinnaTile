// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// CinnaTileApplet@tylerlmelton — Companion panel applet for CinnaTile@tylerlmelton.
// Shows a dynamic mini-grid icon of the monitor's active tiling layout and opens a
// visual layout picker popup with Edit Layouts and CinnaTile Settings actions.
// Automatically docks inline inside Fluent Tray and Controls (between tray icons
// and Quick Settings) when present on the same monitor, and falls back seamlessly
// to its own panel slot during Panel Edit Mode or when standalone.

const Applet = imports.ui.applet;
const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const Main = imports.ui.main;
const Pango = imports.gi.Pango;
const PopupMenu = imports.ui.popupMenu;
const Signals = imports.signals;
const St = imports.gi.St;
const Tooltips = imports.ui.tooltips;
const Util = imports.misc.util;

const EXTENSION_UUID = 'CinnaTile@tylerlmelton';
const EPS = 0.002;

const PREVIEW_W = 86;
const PREVIEW_H = 50;
const MINI_GAP = 3;

const FALLBACK_ACCENT = {
    rgb: { r: 53, g: 132, b: 228 },
    fill: 'rgba(53, 132, 228, 0.30)',
    fillSoft: 'rgba(53, 132, 228, 0.16)',
    fillHover: 'rgba(53, 132, 228, 0.24)',
    fillStrong: 'rgba(53, 132, 228, 0.88)',
    border: 'rgba(53, 132, 228, 0.92)',
    borderSoft: 'rgba(53, 132, 228, 0.72)',
    borderBright: 'rgba(98, 160, 234, 0.95)',
    glow: 'rgba(98, 160, 234, 0.95)',
    solid: 'rgb(53, 132, 228)'
};

const FALLBACK_TILES = [
    { x: 0.0, y: 0.0, width: 0.5, height: 1.0 },
    { x: 0.5, y: 0.0, width: 0.5, height: 0.5 },
    { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }
];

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

function getFluentExternalSlotRegistry() {
    if (!globalThis.__fluentTrayExternalSlot) {
        let reg = {
            hosts: [],
            registerHost(host) {
                if (!this.hosts.includes(host))
                    this.hosts.push(host);
                this.emit('hosts-changed');
            },
            unregisterHost(host) {
                let idx = this.hosts.indexOf(host);
                if (idx >= 0)
                    this.hosts.splice(idx, 1);
                this.emit('hosts-changed');
            },
            notifyHostChanged(host) {
                this.emit('host-updated', host);
            },
            notifyHostMenuOpened(host) {
                this.emit('host-menu-opened', host);
            },
            getHostForMonitor(monitorIndex) {
                return this.hosts.find(h => h.getMonitorIndex() === monitorIndex) || null;
            }
        };
        Signals.addSignalMethods(reg);
        globalThis.__fluentTrayExternalSlot = reg;
    }
    return globalThis.__fluentTrayExternalSlot;
}

function drawRoundedRect(cr, x, y, w, h, r) {
    let radius = Math.max(0, Math.min(r, w / 2, h / 2));
    if (radius < 0.5) {
        cr.rectangle(x, y, w, h);
        return;
    }
    cr.newSubPath();
    cr.arc(x + w - radius, y + radius, radius, -Math.PI / 2, 0);
    cr.arc(x + w - radius, y + h - radius, radius, 0, Math.PI / 2);
    cr.arc(x + radius, y + h - radius, radius, Math.PI / 2, Math.PI);
    cr.arc(x + radius, y + radius, radius, Math.PI, Math.PI * 1.5);
    cr.closePath();
}

class CinnaTileApplet extends Applet.Applet {
    constructor(metadata, orientation, panelHeight, instanceId) {
        super(orientation, panelHeight, instanceId);

        this._metadata = metadata;
        this._orientation = orientation;
        this.setAllowedLayout(Applet.AllowedLayout.BOTH);

        this._bridge = getCinnaTileBridge();
        this._fluentReg = getFluentExternalSlotRegistry();
        this._dockedHost = null;
        this._isDark = true;

        this._extChangedId = 0;
        this._stateChangedId = 0;
        this._styleChangedId = 0;
        this._fluentHostsChangedId = 0;
        this._fluentHostUpdatedId = 0;
        this._fluentHostMenuId = 0;
        this._panelEditModeId = 0;
        this._openEditorIdleId = 0;

        // Clean Fluent outer container (no stock .applet-box background/padding doubling)
        this.actor.remove_style_class_name('applet-box');
        this.actor.add_style_class_name('ct-applet-host-box');

        // Fluent Windows 11-style pill slot (reparented into Fluent Tray and Controls when docked)
        let vertical = this._isVerticalPanel();
        this._slot = new St.BoxLayout({
            style_class: 'ct-fluent-slot ct-panel-dark',
            reactive: !global.settings.get_boolean('panel-edit-mode'),
            track_hover: true,
            x_expand: true,
            y_expand: true,
            vertical: vertical
        });

        this._tile = new St.Bin({
            style_class: vertical ? 'ct-fluent-tile-vertical' : 'ct-fluent-tile',
            x_fill: false,
            y_fill: false,
            x_align: St.Align.MIDDLE,
            y_align: St.Align.MIDDLE
        });

        this._drawingArea = new St.DrawingArea({
            style_class: 'ct-applet-icon-canvas',
            reactive: false
        });
        this._drawingArea.connect('repaint', (area) => this._onIconRepaint(area));

        this._tile.set_child(this._drawingArea);
        this._slot.add(this._tile, { expand: true, x_fill: true, y_fill: true });
        this.actor.add(this._slot, { expand: true, x_fill: true, y_fill: true });

        // Slot pointer interactions (works identically whether docked or standalone)
        this._slot.connect('button-press-event', (_actor, event) => this._onSlotButtonPress(event));
        this._slot.connect('button-release-event', () => {
            this._slot.remove_style_class_name('ct-pressed');
            return Clutter.EVENT_PROPAGATE;
        });
        this._slot.connect('leave-event', () => {
            this._slot.remove_style_class_name('ct-pressed');
            return Clutter.EVENT_PROPAGATE;
        });

        // Attach tooltip directly to the slot so it follows the docked icon
        this.set_applet_tooltip('');
        this._slotTooltip = new Tooltips.PanelItemTooltip(
            { actor: this._slot, _applet: this },
            'CinnaTile',
            orientation
        );

        // Left-click popup menu anchored to this._slot (matches Fluent floating rounded flyout)
        this.menu = new Applet.AppletPopupMenu({ actor: this._slot, _applet: this }, orientation);
        this.menu.setCustomStyleClass('ct-applet-menu');
        this._menuManager.addMenu(this.menu);
        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            this._slot.remove_style_class_name('ct-pressed');
            if (isOpen) {
                this._slot.add_style_class_name('ct-open');
                if (this._dockedHost)
                    this._dockedHost.closeMenus();
                this._rebuildMenu();
            } else {
                this._slot.remove_style_class_name('ct-open');
            }
        });

        // Anchor right-click context menu to this._slot as well
        this._applet_context_menu.sourceActor = this._slot;

        // Helpful shortcuts in right-click context menu
        this._ctxEditItem = new PopupMenu.PopupIconMenuItem(
            'Edit Layouts…',
            'document-edit',
            St.IconType.SYMBOLIC
        );
        this._ctxEditItem.connect('activate', () => this._launchLayoutEditor());
        this._applet_context_menu.addMenuItem(this._ctxEditItem);

        this._ctxSettingsItem = new PopupMenu.PopupIconMenuItem(
            'CinnaTile Settings…',
            'preferences-system',
            St.IconType.SYMBOLIC
        );
        this._ctxSettingsItem.connect('activate', () => this._openExtensionSettings());
        this._applet_context_menu.addMenuItem(this._ctxSettingsItem);

        // Listen for CinnaTile extension lifecycle & live state changes
        this._extChangedId = this._bridge.connect('extension-changed', () => this._syncVisuals());
        this._stateChangedId = this._bridge.connect('state-changed', () => this._syncVisuals());
        this._styleChangedId = this._slot.connect('style-changed', () => {
            if (this._drawingArea)
                this._drawingArea.queue_repaint();
        });

        // Listen for Fluent Tray and Controls host docking / updates / theme changes
        this._fluentHostsChangedId = this._fluentReg.connect('hosts-changed', () => this._syncDockState());
        this._fluentHostUpdatedId = this._fluentReg.connect('host-updated', (_reg, host) => {
            if (host === this._dockedHost) {
                this._syncThemeFromHost();
                this._updateIconDimensions();
            }
        });
        this._fluentHostMenuId = this._fluentReg.connect('host-menu-opened', (_reg, host) => {
            if (host === this._dockedHost && this.menu && this.menu.isOpen) {
                this.menu.close(false);
            }
        });

        // Undock back into our own Cinnamon panel slot during Panel Edit Mode
        this._panelEditModeId = global.settings.connect('changed::panel-edit-mode', () => {
            this._onPanelEditModeChanged();
        });

        this._updateIconDimensions();
        this._syncVisuals();
    }

    // -------------------------------------------------------------------------
    // Fluent Tray and Controls Auto-Docking
    // -------------------------------------------------------------------------

    _syncDockState() {
        if (!this._slot || this._slot.is_finalized())
            return;

        let editMode = global.settings.get_boolean('panel-edit-mode');
        let targetHost = (!editMode && this.panel)
            ? this._fluentReg.getHostForMonitor(this._getMonitorIndex())
            : null;

        if (targetHost === this._dockedHost) {
            if (this._dockedHost) {
                this._syncThemeFromHost();
                this._updateIconDimensions();
            }
            return;
        }

        // Detach from previous host if any
        if (this._dockedHost) {
            this._dockedHost.detachWidget(this._slot);
            this._dockedHost = null;
        }

        if (targetHost && targetHost.attachWidget(this._slot)) {
            this._dockedHost = targetHost;
            this.actor.hide();
            this._syncThemeFromHost();
            this._syncOrientationClasses(targetHost.getOrientation());
        } else {
            // Standalone in our own Cinnamon panel slot
            let parent = this._slot.get_parent();
            if (parent && parent !== this.actor)
                parent.remove_child(this._slot);
            if (this._slot.get_parent() !== this.actor)
                this.actor.add(this._slot, { expand: true, x_fill: true, y_fill: true });
            this.actor.show();
            this._syncThemeStandalone();
            this._syncOrientationClasses(this._orientation);
        }

        this._slot.reactive = !editMode;
        this._updateIconDimensions();
        this._syncVisuals();
    }

    _syncThemeFromHost() {
        if (!this._dockedHost || !this._slot || this._slot.is_finalized())
            return;
        this._applyPanelThemeClass(this._dockedHost.isDark());
    }

    _syncThemeStandalone() {
        if (!this._slot || this._slot.is_finalized())
            return;
        // Infer dark vs light from Cinnamon's panel foreground color luminance
        let isDark = true;
        try {
            let fg = this.actor.get_theme_node().get_foreground_color();
            if (fg && fg.alpha > 0) {
                let lum = 0.299 * fg.red + 0.587 * fg.green + 0.114 * fg.blue;
                isDark = lum >= 128;
            }
        } catch (_e) {
            // keep default dark
        }
        this._applyPanelThemeClass(isDark);
    }

    _applyPanelThemeClass(isDark) {
        this._isDark = Boolean(isDark);
        if (this._isDark) {
            this._slot.remove_style_class_name('ct-panel-light');
            this._slot.add_style_class_name('ct-panel-dark');
        } else {
            this._slot.remove_style_class_name('ct-panel-dark');
            this._slot.add_style_class_name('ct-panel-light');
        }
        if (this._drawingArea)
            this._drawingArea.queue_repaint();
    }

    _syncOrientationClasses(orientation) {
        let vertical = (orientation === St.Side.LEFT || orientation === St.Side.RIGHT);
        if (this._slot && !this._slot.is_finalized()) {
            this._slot.set_vertical(vertical);
        }
        if (this._tile && !this._tile.is_finalized()) {
            this._tile.style_class = vertical ? 'ct-fluent-tile-vertical' : 'ct-fluent-tile';
        }
        if (this._slotTooltip) {
            this._slotTooltip.orientation = orientation;
        }
        if (this.menu) {
            this.menu.setOrientation(orientation);
        }
        if (this._applet_context_menu) {
            this._applet_context_menu.setOrientation(orientation);
        }
    }

    _onPanelEditModeChanged() {
        let editMode = global.settings.get_boolean('panel-edit-mode');
        if (editMode) {
            if (this.menu && this.menu.isOpen)
                this.menu.close(false);
            if (this._slot)
                this._slot.remove_style_class_name('ct-pressed');
        }
        this._syncDockState();
    }

    _onSlotButtonPress(event) {
        if (global.settings.get_boolean('panel-edit-mode'))
            return Clutter.EVENT_PROPAGATE;

        if (this._slotTooltip)
            this._slotTooltip.hide();

        let button = event.get_button();
        if (button === 1) {
            this._slot.add_style_class_name('ct-pressed');
            if (this._applet_context_menu && this._applet_context_menu.isOpen)
                this._applet_context_menu.close(false);
            this.menu.toggle();
            return Clutter.EVENT_STOP;
        }
        if (button === 3) {
            if (this.menu && this.menu.isOpen)
                this.menu.close(false);
            if (this._dockedHost)
                this._dockedHost.closeMenus();
            if (this._applet_context_menu && this._applet_context_menu._getMenuItems().length > 0)
                this._applet_context_menu.toggle();
            return Clutter.EVENT_STOP;
        }
        return Clutter.EVENT_PROPAGATE;
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    _getApi() {
        return (this._bridge && this._bridge.api) ? this._bridge.api : null;
    }

    _getMonitorIndex() {
        if (this.panel && typeof this.panel.monitorIndex === 'number' && this.panel.monitorIndex >= 0) {
            return this.panel.monitorIndex;
        }
        return Main.layoutManager.primaryIndex || 0;
    }

    _getEffectiveOrientation() {
        return this._dockedHost ? this._dockedHost.getOrientation() : this._orientation;
    }

    _isVerticalPanel() {
        let orient = this._getEffectiveOrientation();
        return orient === St.Side.LEFT || orient === St.Side.RIGHT;
    }

    _updateIconDimensions() {
        if (!this._drawingArea || this._drawingArea.is_finalized())
            return;

        let scale = global.ui_scale || 1;
        let baseSize = 16;
        if (this._dockedHost) {
            baseSize = this._dockedHost.getIconSize() || 16;
        } else if (this.panel) {
            let panelIconSize = this.getPanelIconSize(St.IconType.SYMBOLIC);
            if (panelIconSize && panelIconSize > 0)
                baseSize = panelIconSize;
        }

        // Match Fluent symbolic icon visual height (slightly wider than tall like a screen)
        let w = Math.max(Math.round(16 * scale), Math.round(baseSize * 1.18 * scale));
        let h = Math.max(Math.round(12 * scale), Math.round(baseSize * 0.90 * scale));
        let margin = Math.round(10 * scale);
        let panelH = this._dockedHost
            ? this._dockedHost.getPanelHeight()
            : (this.panel ? (this._panelHeight || Math.round(36 * scale)) : Math.round(36 * scale));

        if (this._isVerticalPanel()) {
            let maxW = Math.max(Math.round(16 * scale), panelH - margin);
            if (w > maxW) {
                let ratio = maxW / w;
                w = Math.round(maxW);
                h = Math.max(Math.round(11 * scale), Math.round(h * ratio));
            }
        } else {
            let maxH = Math.max(Math.round(12 * scale), panelH - margin);
            if (h > maxH) {
                let ratio = maxH / h;
                h = Math.round(maxH);
                w = Math.max(Math.round(16 * scale), Math.round(w * ratio));
            }
        }

        this._drawingArea.set_size(w, h);
        this._drawingArea.queue_repaint();
    }

    _syncVisuals() {
        let api = this._getApi();
        let tooltipText;
        if (api) {
            let monIdx = this._getMonitorIndex();
            let active = api.getActiveLayout(monIdx);
            let layoutName = active ? active.name : 'Default';
            tooltipText = `CinnaTile — ${layoutName}\nClick to switch layout`;
        } else {
            tooltipText = 'CinnaTile (extension not enabled)\nClick for options';
        }

        if (this._slotTooltip)
            this._slotTooltip.set_text(tooltipText);

        if (this._drawingArea && !this._drawingArea.is_finalized())
            this._drawingArea.queue_repaint();

        if (this.menu && this.menu.isOpen)
            this._rebuildMenu();
    }

    // -------------------------------------------------------------------------
    // Dynamic Mini-Grid Panel Icon (Cairo)
    // -------------------------------------------------------------------------

    _onIconRepaint(area) {
        let cr = area.get_context();
        let [w, h] = area.get_surface_size();
        if (w <= 0 || h <= 0) {
            cr.$dispose();
            return;
        }

        let scale = St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
        let api = this._getApi();
        let connected = Boolean(api);

        let tiles = FALLBACK_TILES;
        if (api) {
            let active = api.getActiveLayout(this._getMonitorIndex());
            if (active && Array.isArray(active.tiles) && active.tiles.length > 0) {
                tiles = active.tiles;
            }
        }

        // Read foreground color from our Fluent slot so icon matches Fluent Dark / Light perfectly
        let r = this._isDark ? 1.0 : 0.094;
        let g = this._isDark ? 1.0 : 0.094;
        let b = this._isDark ? 1.0 : 0.094;
        let a = 0.92;
        try {
            let node = this._slot.get_theme_node();
            let fg = node.get_foreground_color();
            if (fg && fg.alpha > 0) {
                r = fg.red / 255.0;
                g = fg.green / 255.0;
                b = fg.blue / 255.0;
                a = fg.alpha / 255.0;
            }
        } catch (_e) {
            // keep fallback
        }

        let pad = Math.max(1, Math.round(0.8 * scale));
        let innerW = Math.max(4, w - pad * 2);
        let innerH = Math.max(4, h - pad * 2);
        let gap = Math.max(1.5, Math.round(1.6 * scale));
        let halfGapA = Math.floor(gap / 2);
        let halfGapB = Math.ceil(gap / 2);
        let cornerR = Math.max(1.4, 1.8 * scale);

        if (connected) {
            cr.setSourceRGBA(r, g, b, a);
        } else {
            cr.setSourceRGBA(r, g, b, a * 0.45);
            cr.setLineWidth(Math.max(1, Math.round(1.2 * scale)));
        }

        for (let t of tiles) {
            let x1 = pad + Math.round(t.x * innerW);
            let y1 = pad + Math.round(t.y * innerH);
            let x2 = pad + Math.round((t.x + t.width) * innerW);
            let y2 = pad + Math.round((t.y + t.height) * innerH);

            let pL = t.x <= EPS ? 0 : halfGapB;
            let pR = (t.x + t.width) >= (1.0 - EPS) ? 0 : halfGapA;
            let pT = t.y <= EPS ? 0 : halfGapB;
            let pB = (t.y + t.height) >= (1.0 - EPS) ? 0 : halfGapA;

            let tx = x1 + pL;
            let ty = y1 + pT;
            let tw = Math.max(2, (x2 - x1) - pL - pR);
            let th = Math.max(2, (y2 - y1) - pT - pB);

            if (connected) {
                drawRoundedRect(cr, tx, ty, tw, th, cornerR);
                cr.fill();
            } else {
                drawRoundedRect(cr, tx + 0.5, ty + 0.5, Math.max(1, tw - 1), Math.max(1, th - 1), cornerR);
                cr.stroke();
            }
        }

        cr.$dispose();
    }

    // -------------------------------------------------------------------------
    // Left-Click Popup Menu
    // -------------------------------------------------------------------------

    _rebuildMenu() {
        this.menu.removeAll();

        let api = this._getApi();
        if (!api) {
            this._buildDisconnectedMenu();
            return;
        }

        let monIdx = this._getMonitorIndex();
        let layouts = api.getLayouts() || [];
        let activeId = api.getActiveLayoutId(monIdx);
        let activeLayout = layouts.find(l => l.id === activeId) || layouts[0] || null;
        let accent = api.getAccent() || FALLBACK_ACCENT;
        let monitorCount = (Main.layoutManager && Main.layoutManager.monitors)
            ? Main.layoutManager.monitors.length
            : 1;

        let section = new PopupMenu.PopupMenuSection();
        let container = new St.BoxLayout({
            style_class: 'ct-applet-menu-container',
            vertical: true
        });

        // Header row
        let headerRow = new St.BoxLayout({
            style_class: 'ct-applet-header',
            vertical: false
        });
        let titleLabel = new St.Label({
            style_class: 'ct-applet-title',
            text: monitorCount > 1 ? `CinnaTile · Monitor ${monIdx + 1}` : 'CinnaTile',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER
        });
        headerRow.add_child(titleLabel);

        if (activeLayout) {
            let activeBadge = new St.Label({
                style_class: 'ct-applet-active-badge',
                text: activeLayout.name,
                y_align: Clutter.ActorAlign.CENTER
            });
            headerRow.add_child(activeBadge);
        }
        container.add_child(headerRow);

        // Visual Layout Picker Grid
        let cols = layouts.length <= 4 ? 2 : 3;
        let gridBox = new St.BoxLayout({
            style_class: 'ct-applet-grid',
            vertical: true
        });

        for (let rowStart = 0; rowStart < layouts.length; rowStart += cols) {
            let rowBox = new St.BoxLayout({
                style_class: 'ct-applet-row',
                vertical: false
            });
            for (let i = rowStart; i < Math.min(rowStart + cols, layouts.length); i++) {
                let layout = layouts[i];
                let isActive = (layout.id === activeId);
                let card = this._createLayoutCard(layout, isActive, accent, monIdx);
                rowBox.add_child(card);
            }
            gridBox.add_child(rowBox);
        }
        container.add_child(gridBox);

        section.actor.add_child(container);
        this.menu.addMenuItem(section);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Action items: Edit Layouts & CinnaTile Settings
        let editItem = new PopupMenu.PopupIconMenuItem(
            'Edit Layouts…',
            'document-edit',
            St.IconType.SYMBOLIC
        );
        editItem.connect('activate', () => this._launchLayoutEditor());
        this.menu.addMenuItem(editItem);

        let settingsItem = new PopupMenu.PopupIconMenuItem(
            'CinnaTile Settings…',
            'preferences-system',
            St.IconType.SYMBOLIC
        );
        settingsItem.connect('activate', () => this._openExtensionSettings());
        this.menu.addMenuItem(settingsItem);
    }

    _createLayoutCard(layout, isActive, accent, monIdx) {
        let btn = new St.Button({
            style_class: isActive ? 'ct-applet-card ct-applet-card-active' : 'ct-applet-card',
            reactive: true,
            can_focus: true,
            track_hover: true
        });

        let content = new St.BoxLayout({
            style_class: 'ct-applet-card-inner',
            vertical: true
        });

        let scale = global.ui_scale || 1;
        let previewW = Math.round(PREVIEW_W * scale);
        let previewH = Math.round(PREVIEW_H * scale);
        let pad = Math.round(5 * scale);
        let miniGap = Math.round(MINI_GAP * scale);

        let preview = new St.Widget({
            style_class: 'ct-applet-preview',
            width: previewW,
            height: previewH,
            reactive: false
        });

        let iw = previewW - pad * 2;
        let ih = previewH - pad * 2;
        let miniTiles = [];

        for (let t of layout.tiles) {
            let x1 = pad + Math.round(t.x * iw);
            let y1 = pad + Math.round(t.y * ih);
            let x2 = pad + Math.round((t.x + t.width) * iw);
            let y2 = pad + Math.round((t.y + t.height) * ih);

            let pL = t.x <= EPS ? 0 : Math.ceil(miniGap / 2);
            let pR = (t.x + t.width) >= (1.0 - EPS) ? 0 : Math.floor(miniGap / 2);
            let pT = t.y <= EPS ? 0 : Math.ceil(miniGap / 2);
            let pB = (t.y + t.height) >= (1.0 - EPS) ? 0 : Math.floor(miniGap / 2);

            let tileBox = new St.Widget({
                style_class: 'ct-applet-mini-tile',
                reactive: false,
                x: x1 + pL,
                y: y1 + pT,
                width: Math.max(Math.round(6 * scale), (x2 - x1) - pL - pR),
                height: Math.max(Math.round(6 * scale), (y2 - y1) - pT - pB)
            });
            preview.add_child(tileBox);
            miniTiles.push(tileBox);
        }

        content.add_child(preview);

        let nameLabel = new St.Label({
            style_class: 'ct-applet-card-name',
            text: layout.name,
            x_align: Clutter.ActorAlign.CENTER
        });
        nameLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        nameLabel.set_style(`max-width: ${PREVIEW_W}px;`);
        content.add_child(nameLabel);

        btn.set_child(content);

        const applyCardStyle = (hovered) => {
            if (isActive) {
                btn.set_style(
                    `background-color: ${hovered ? accent.fillHover : accent.fillSoft}; ` +
                    `border: 2px solid ${accent.border};`
                );
                for (let tileBox of miniTiles) {
                    tileBox.set_style(
                        `background-color: ${accent.fillStrong}; ` +
                        `border-color: ${accent.borderBright};`
                    );
                }
            } else if (hovered) {
                btn.set_style(
                    `background-color: ${accent.fillSoft}; ` +
                    `border: 2px solid ${accent.borderSoft};`
                );
                for (let tileBox of miniTiles) {
                    tileBox.set_style(
                        `background-color: ${accent.fill}; ` +
                        `border-color: ${accent.borderSoft};`
                    );
                }
            } else {
                btn.set_style('');
                for (let tileBox of miniTiles) {
                    tileBox.set_style('');
                }
            }
        };

        applyCardStyle(false);

        btn.connect('enter-event', () => applyCardStyle(true));
        btn.connect('leave-event', () => applyCardStyle(false));
        btn.connect('clicked', () => {
            this.menu.close(true);
            let api = this._getApi();
            if (api) {
                api.setActiveLayout(monIdx, layout.id, false);
            }
        });

        return btn;
    }

    _buildDisconnectedMenu() {
        let section = new PopupMenu.PopupMenuSection();
        let box = new St.BoxLayout({
            style_class: 'ct-applet-disconnected',
            vertical: true
        });

        let title = new St.Label({
            style_class: 'ct-applet-title',
            text: 'CinnaTile'
        });
        let msg = new St.Label({
            style_class: 'ct-applet-disconnected-msg',
            text: 'The CinnaTile extension is not enabled.\nEnable it in System Settings → Extensions.'
        });
        box.add_child(title);
        box.add_child(msg);

        section.actor.add_child(box);
        this.menu.addMenuItem(section);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        let openExtItem = new PopupMenu.PopupIconMenuItem(
            'Open Extensions Settings…',
            'preferences-system',
            St.IconType.SYMBOLIC
        );
        openExtItem.connect('activate', () => {
            this.menu.close(false);
            Util.spawnCommandLine('cinnamon-settings extensions');
        });
        this.menu.addMenuItem(openExtItem);
    }

    // -------------------------------------------------------------------------
    // Actions
    // -------------------------------------------------------------------------

    _launchLayoutEditor() {
        let api = this._getApi();
        if (!api) {
            Util.spawnCommandLine('cinnamon-settings extensions');
            return;
        }
        if (this.menu && this.menu.isOpen)
            this.menu.close(false);

        let monIdx = this._getMonitorIndex();
        if (this._openEditorIdleId > 0) {
            GLib.source_remove(this._openEditorIdleId);
            this._openEditorIdleId = 0;
        }
        // Defer one idle tick so the popup menu releases its modal grab before LayoutEditor pushes modal
        this._openEditorIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._openEditorIdleId = 0;
            let liveApi = this._getApi();
            if (liveApi)
                liveApi.openLayoutEditor(monIdx);
            return GLib.SOURCE_REMOVE;
        });
    }

    _openExtensionSettings() {
        if (this.menu && this.menu.isOpen)
            this.menu.close(false);

        let api = this._getApi();
        if (api && api.openSettings) {
            api.openSettings();
        } else {
            Util.spawnCommandLine(`xlet-settings extension ${EXTENSION_UUID}`);
        }
    }

    // -------------------------------------------------------------------------
    // Applet Lifecycle Callbacks
    // -------------------------------------------------------------------------

    on_applet_clicked(_event) {
        // Clicks are handled directly on this._slot so docked & standalone behave identically
    }

    on_applet_added_to_panel() {
        this._syncDockState();
        this._updateIconDimensions();
        this._syncVisuals();
    }

    on_orientation_changed(orientation) {
        this._orientation = orientation;
        if (!this._dockedHost) {
            this._syncOrientationClasses(orientation);
        }
        this._updateIconDimensions();
    }

    on_panel_height_changed() {
        this._updateIconDimensions();
    }

    on_panel_icon_size_changed(_size) {
        this._updateIconDimensions();
    }

    on_applet_removed_from_panel() {
        if (this._openEditorIdleId > 0) {
            GLib.source_remove(this._openEditorIdleId);
            this._openEditorIdleId = 0;
        }

        // Detach cleanly from Fluent Tray and Controls before destroying our slot
        if (this._dockedHost) {
            this._dockedHost.detachWidget(this._slot);
            this._dockedHost = null;
        }

        if (this._panelEditModeId > 0) {
            try { global.settings.disconnect(this._panelEditModeId); } catch (_e) {}
            this._panelEditModeId = 0;
        }

        if (this._fluentReg) {
            if (this._fluentHostsChangedId > 0) {
                this._fluentReg.disconnect(this._fluentHostsChangedId);
                this._fluentHostsChangedId = 0;
            }
            if (this._fluentHostUpdatedId > 0) {
                this._fluentReg.disconnect(this._fluentHostUpdatedId);
                this._fluentHostUpdatedId = 0;
            }
            if (this._fluentHostMenuId > 0) {
                this._fluentReg.disconnect(this._fluentHostMenuId);
                this._fluentHostMenuId = 0;
            }
        }

        if (this._bridge) {
            if (this._extChangedId > 0) {
                this._bridge.disconnect(this._extChangedId);
                this._extChangedId = 0;
            }
            if (this._stateChangedId > 0) {
                this._bridge.disconnect(this._stateChangedId);
                this._stateChangedId = 0;
            }
        }

        if (this._styleChangedId > 0 && this._slot && !this._slot.is_finalized()) {
            this._slot.disconnect(this._styleChangedId);
            this._styleChangedId = 0;
        }

        if (this._slotTooltip) {
            try { this._slotTooltip.destroy(); } catch (_e) {}
            this._slotTooltip = null;
        }

        if (this.menu) {
            this._menuManager.removeMenu(this.menu);
            this.menu.destroy();
            this.menu = null;
        }

        if (this._slot && !this._slot.is_finalized()) {
            this._slot.destroy();
            this._slot = null;
        }
    }
}

function main(metadata, orientation, panelHeight, instanceId) {
    return new CinnaTileApplet(metadata, orientation, panelHeight, instanceId);
}
