// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Window tiling engine: applies pixel geometry to Meta.Window safely on Cinnamon/Muffin,
// remembers pre-tiled floating geometry for restore/untile, and tracks tiled state.

const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;
const Main = imports.ui.main;

const Extension = imports.ui.extension;
const Me = (typeof Extension.getCurrentExtension === 'function')
    ? Extension.getCurrentExtension()
    : null;
const Layouts = Me ? Me.imports.layouts : require('./layouts');

var WindowTiler = class WindowTiler {
    constructor(getConfigFn) {
        this._getConfig = getConfigFn;
        // Meta.Window -> { x, y, width, height }
        this._originalRects = new WeakMap();
        // Meta.Window -> { layoutId, monitorIndex, tileIndices, normRect, pixelRect }
        this._tiledStates = new WeakMap();
        this._pendingIdleIds = new Set();
    }

    destroy() {
        for (let id of this._pendingIdleIds) {
            GLib.source_remove(id);
        }
        this._pendingIdleIds.clear();
    }

    isTileable(metaWindow) {
        if (!metaWindow)
            return false;
        let type = metaWindow.get_window_type();
        if (type !== Meta.WindowType.NORMAL && type !== Meta.WindowType.DIALOG)
            return false;
        if (metaWindow.is_fullscreen && metaWindow.is_fullscreen())
            return false;
        // Muffin returns false for allows_resize() while a window is maximized,
        // even though it can be unmaximized and tiled normally.
        let isMaximized = metaWindow.get_maximized && metaWindow.get_maximized() !== 0;
        if (!isMaximized && metaWindow.allows_resize && !metaWindow.allows_resize())
            return false;
        return true;
    }

    getWorkArea(monitorIndex) {
        let ws = global.workspace_manager.get_active_workspace();
        let monitors = Main.layoutManager.monitors;
        let safeIdx = Math.max(0, Math.min(monitorIndex, monitors.length - 1));
        if (ws) {
            let area = ws.get_work_area_for_monitor(safeIdx);
            if (area && area.width > 0 && area.height > 0)
                return { x: area.x, y: area.y, width: area.width, height: area.height };
        }
        let m = monitors[safeIdx];
        return { x: m.x, y: m.y, width: m.width, height: m.height };
    }

    getMonitorIndexAtPoint(px, py) {
        let monitors = Main.layoutManager.monitors;
        for (let i = 0; i < monitors.length; i++) {
            let m = monitors[i];
            if (px >= m.x && px < m.x + m.width && py >= m.y && py < m.y + m.height)
                return i;
        }
        return Main.layoutManager.primaryIndex >= 0 ? Main.layoutManager.primaryIndex : 0;
    }

    getTiledState(metaWindow) {
        if (!metaWindow)
            return null;
        return this._tiledStates.get(metaWindow) || null;
    }

    clearTiledState(metaWindow) {
        if (!metaWindow)
            return;
        this._tiledStates.delete(metaWindow);
    }

    /**
     * Refresh a window's tracked tiled pixelRect & normRect after a manual/complementing resize.
     */
    updateTiledGeometry(metaWindow, monitorIndex) {
        if (!metaWindow)
            return;
        let state = this._tiledStates.get(metaWindow);
        if (!state)
            return;
        let fr = metaWindow.get_frame_rect();
        if (!fr || fr.width <= 0 || fr.height <= 0)
            return;
        let monIdx = (monitorIndex !== undefined && monitorIndex >= 0) ? monitorIndex : metaWindow.get_monitor();
        let wa = this.getWorkArea(monIdx);
        if (!wa || wa.width <= 0 || wa.height <= 0)
            return;

        state.monitorIndex = monIdx;
        state.pixelRect = { x: fr.x, y: fr.y, width: fr.width, height: fr.height };
        state.normRect = {
            x: Math.max(0, Math.min(1, (fr.x - wa.x) / wa.width)),
            y: Math.max(0, Math.min(1, (fr.y - wa.y) / wa.height)),
            width: Math.max(0.05, Math.min(1, fr.width / wa.width)),
            height: Math.max(0.05, Math.min(1, fr.height / wa.height))
        };
    }

    hasOriginalRect(metaWindow) {
        return metaWindow ? this._originalRects.has(metaWindow) : false;
    }

    saveOriginalRectIfNeeded(metaWindow) {
        if (!metaWindow || this._originalRects.has(metaWindow))
            return;
        // Do not overwrite saved floating size if currently maximized or already tiled
        if (metaWindow.get_maximized() !== 0)
            return;
        let rect = metaWindow.get_frame_rect();
        if (rect && rect.width > 50 && rect.height > 50) {
            this._originalRects.set(metaWindow, {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height
            });
        }
    }

    /**
     * Tile `metaWindow` to a normalized rect (covering one or more tiles) on `monitorIndex`.
     */
    tileWindowToNormRect(metaWindow, normRect, monitorIndex, metaInfo) {
        if (!this.isTileable(metaWindow) || !normRect)
            return false;

        let cfg = this._getConfig();
        let workArea = this.getWorkArea(monitorIndex);
        let pixelRect = Layouts.computeTilePixelRect(
            normRect,
            workArea,
            cfg.innerGap,
            cfg.outerGap,
            cfg.smartGaps
        );

        this.saveOriginalRectIfNeeded(metaWindow);

        this._applyRect(metaWindow, pixelRect, true);

        this._tiledStates.set(metaWindow, {
            layoutId: metaInfo ? metaInfo.layoutId : null,
            monitorIndex: monitorIndex,
            tileIndices: metaInfo && metaInfo.tileIndices ? metaInfo.tileIndices.slice() : [],
            normRect: {
                x: normRect.x,
                y: normRect.y,
                width: normRect.width,
                height: normRect.height
            },
            pixelRect: pixelRect
        });

        return true;
    }

    /**
     * Tile `metaWindow` to one or more tile indices of `layout` on `monitorIndex`.
     */
    tileWindowToTiles(metaWindow, layout, tileIndices, monitorIndex) {
        if (!layout || !tileIndices || tileIndices.length === 0)
            return false;

        let selectedTiles = [];
        for (let idx of tileIndices) {
            if (idx >= 0 && idx < layout.tiles.length)
                selectedTiles.push(layout.tiles[idx]);
        }
        if (selectedTiles.length === 0)
            return false;

        let normRect = Layouts.unionNormalizedRects(selectedTiles);
        return this.tileWindowToNormRect(metaWindow, normRect, monitorIndex, {
            layoutId: layout.id,
            tileIndices: tileIndices
        });
    }

    /**
     * Restore a window back to its pre-tiled floating size (centered around pointer if requested).
     */
    restoreWindowSize(metaWindow, anchorPointer) {
        if (!metaWindow)
            return false;

        let orig = this._originalRects.get(metaWindow);
        this._tiledStates.delete(metaWindow);

        if (!orig) {
            if (metaWindow.get_maximized() !== 0) {
                metaWindow.unmaximize(Meta.MaximizeFlags.BOTH);
                return true;
            }
            return false;
        }

        this._originalRects.delete(metaWindow);

        let targetX = orig.x;
        let targetY = orig.y;

        if (anchorPointer) {
            let [px, py] = global.get_pointer();
            targetX = Math.round(px - orig.width / 2);
            targetY = Math.round(py - 18);
        }

        this._applyRect(metaWindow, {
            x: targetX,
            y: targetY,
            width: orig.width,
            height: orig.height
        }, false);

        return true;
    }

    /**
     * Center `metaWindow` cleanly on its current monitor.
     */
    centerWindow(metaWindow) {
        if (!this.isTileable(metaWindow))
            return false;

        if (metaWindow.get_maximized() !== 0)
            metaWindow.unmaximize(Meta.MaximizeFlags.BOTH);

        let monIdx = metaWindow.get_monitor();
        let workArea = this.getWorkArea(monIdx);
        let rect = metaWindow.get_frame_rect();

        let w = Math.min(rect.width, workArea.width);
        let h = Math.min(rect.height, workArea.height);
        let x = workArea.x + Math.round((workArea.width - w) / 2);
        let y = workArea.y + Math.round((workArea.height - h) / 2);

        this._tiledStates.delete(metaWindow);
        this._applyRect(metaWindow, { x, y, width: w, height: h }, false);
        return true;
    }

    /**
     * Return list of empty tile indices in `layout` on `monitorIndex` for the active workspace,
     * checking which tiles are already occupied by visible non-minimized windows.
     */
    getEmptyTileIndices(layout, monitorIndex, excludeWindow) {
        if (!layout || !layout.tiles)
            return [];

        let ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return [];

        let windows = ws.list_windows().filter(w => {
            if (!w || w === excludeWindow) return false;
            if (w.minimized) return false;
            if (w.get_window_type() !== Meta.WindowType.NORMAL) return false;
            return w.get_monitor() === monitorIndex;
        });

        let workArea = this.getWorkArea(monitorIndex);
        let cfg = this._getConfig();
        let occupied = new Set();

        for (let i = 0; i < layout.tiles.length; i++) {
            let tileRect = Layouts.computeTilePixelRect(
                layout.tiles[i], workArea, cfg.innerGap, cfg.outerGap, cfg.smartGaps
            );
            let tcx = tileRect.x + tileRect.width / 2;
            let tcy = tileRect.y + tileRect.height / 2;

            // Check tracked state first (fast & exact)
            if (excludeWindow) {
                let exState = this._tiledStates.get(excludeWindow);
                if (exState && exState.monitorIndex === monitorIndex && exState.layoutId === layout.id) {
                    if (exState.tileIndices.includes(i)) {
                        occupied.add(i);
                        continue;
                    }
                }
            }

            for (let w of windows) {
                let st = this._tiledStates.get(w);
                if (st && st.monitorIndex === monitorIndex && st.layoutId === layout.id && st.tileIndices.includes(i)) {
                    occupied.add(i);
                    break;
                }
                let fr = w.get_frame_rect();
                if (fr && tcx >= fr.x && tcx <= fr.x + fr.width && tcy >= fr.y && tcy <= fr.y + fr.height) {
                    // Only count as occupying this tile if the window roughly fits inside or matches this tile
                    let overlapW = Math.min(fr.x + fr.width, tileRect.x + tileRect.width) - Math.max(fr.x, tileRect.x);
                    let overlapH = Math.min(fr.y + fr.height, tileRect.y + tileRect.height) - Math.max(fr.y, tileRect.y);
                    if (overlapW > tileRect.width * 0.65 && overlapH > tileRect.height * 0.65) {
                        occupied.add(i);
                        break;
                    }
                }
            }
        }

        let empty = [];
        for (let i = 0; i < layout.tiles.length; i++) {
            if (!occupied.has(i))
                empty.push(i);
        }
        return empty;
    }

    _applyRect(metaWindow, rect, retryOnce) {
        if (!metaWindow)
            return;

        if (metaWindow.get_maximized() !== 0) {
            metaWindow.unmaximize(Meta.MaximizeFlags.BOTH);
        }

        if (metaWindow.minimized) {
            metaWindow.unminimize();
        }

        try {
            metaWindow.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
        } catch (e) {
            global.logError(`[CinnaTile] move_resize_frame failed: ${e.message}`);
            return;
        }

        if (retryOnce) {
            // Some CSD/Electron apps ignore the first resize right after unmaximize or grab-end;
            // schedule a lightweight follow-up frame to guarantee crisp final alignment.
            let id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 35, () => {
                this._pendingIdleIds.delete(id);
                try {
                    if (!metaWindow || metaWindow.get_compositor_private() === null)
                        return GLib.SOURCE_REMOVE;
                    if (metaWindow.get_maximized() !== 0)
                        metaWindow.unmaximize(Meta.MaximizeFlags.BOTH);
                    let cur = metaWindow.get_frame_rect();
                    if (Math.abs(cur.x - rect.x) > 2 || Math.abs(cur.y - rect.y) > 2 ||
                        Math.abs(cur.width - rect.width) > 2 || Math.abs(cur.height - rect.height) > 2) {
                        metaWindow.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
                    }
                } catch (_e) {
                    // Window may have closed in the meantime
                }
                return GLib.SOURCE_REMOVE;
            });
            this._pendingIdleIds.add(id);
        }
    }
};
