// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-
// Smart Complementing Resize for CinnaTile:
// When resizing an edge or corner of a tiled window, smoothly resizes adjacent tiled
// windows sharing that horizontal and/or vertical seam in real time (just like Windows 11
// Snap Groups and GNOME Tiling Shell).

const GLib = imports.gi.GLib;
const Meta = imports.gi.Meta;

const RESIZE_POLL_MS = 16; // ~60fps only while actively resizing
const MIN_WIN_WIDTH = 120;
const MIN_WIN_HEIGHT = 100;
const MIN_ORTHO_OVERLAP = 36;
const SAME_EDGE_TOL = 8;

function parseResizeOp(op) {
    let top = false, bottom = false, left = false, right = false;
    switch (op) {
        case Meta.GrabOp.RESIZING_N:
        case Meta.GrabOp.KEYBOARD_RESIZING_N:
            top = true;
            break;
        case Meta.GrabOp.RESIZING_S:
        case Meta.GrabOp.KEYBOARD_RESIZING_S:
            bottom = true;
            break;
        case Meta.GrabOp.RESIZING_E:
        case Meta.GrabOp.KEYBOARD_RESIZING_E:
            right = true;
            break;
        case Meta.GrabOp.RESIZING_W:
        case Meta.GrabOp.KEYBOARD_RESIZING_W:
            left = true;
            break;
        case Meta.GrabOp.RESIZING_NE:
        case Meta.GrabOp.KEYBOARD_RESIZING_NE:
            top = true;
            right = true;
            break;
        case Meta.GrabOp.RESIZING_NW:
        case Meta.GrabOp.KEYBOARD_RESIZING_NW:
            top = true;
            left = true;
            break;
        case Meta.GrabOp.RESIZING_SE:
        case Meta.GrabOp.KEYBOARD_RESIZING_SE:
            bottom = true;
            right = true;
            break;
        case Meta.GrabOp.RESIZING_SW:
        case Meta.GrabOp.KEYBOARD_RESIZING_SW:
            bottom = true;
            left = true;
            break;
        default:
            return null;
    }
    return { top, bottom, left, right };
}

function overlapLength(a1, a2, b1, b2) {
    return Math.max(0, Math.min(a2, b2) - Math.max(a1, b1));
}

function cloneRect(r) {
    return { x: r.x, y: r.y, width: r.width, height: r.height };
}

/**
 * Given a sorted list of already-covered 1D intervals `covered` ([start, end]),
 * returns how much of [s, e] is NOT yet covered.
 */
function uncoveredLength(s, e, covered) {
    if (e <= s)
        return 0;
    let segments = [[s, e]];
    for (let [cs, ce] of covered) {
        let next = [];
        for (let [a, b] of segments) {
            if (ce <= a || cs >= b) {
                next.push([a, b]);
            } else {
                if (cs > a) next.push([a, cs]);
                if (ce < b) next.push([ce, b]);
            }
        }
        segments = next;
        if (segments.length === 0)
            return 0;
    }
    let total = 0;
    for (let [a, b] of segments)
        total += (b - a);
    return total;
}

var SmartResizer = class SmartResizer {
    constructor(getConfigFn, tiler, isModifierActiveFn) {
        this._getConfig = getConfigFn;
        this._tiler = tiler;
        this._isModifierActive = isModifierActiveFn;

        this._activeWindow = null;
        this._monitorIndex = -1;
        this._axes = null;
        this._startRect = null;
        this._lastSourceRect = null;
        // Map<Meta.Window, { window, startRect, lastApplied, hRole, hDelta, vRole, vDelta }>
        this._neighbors = new Map();

        this._pollId = 0;
        this._settleId = 0;
    }

    isActive() {
        return this._activeWindow !== null;
    }

    /**
     * Called from extension's grab-op-begin handler.
     * Returns true if this grab is a tracked resize operation.
     */
    onGrabBegin(metaWindow, op) {
        let axes = parseResizeOp(op);
        if (!axes || !metaWindow)
            return false;

        let cfg = this._getConfig();
        if (!cfg.enableResizeComplementing)
            return false;

        // Allow bypassing smart resize by holding the configured skip modifier
        let [, , mods] = global.get_pointer();
        if (this._isModifierActive &&
            this._isModifierActive(cfg.resizeComplementingSkipKey, mods)) {
            return false;
        }

        if (metaWindow.get_window_type() !== Meta.WindowType.NORMAL)
            return false;
        if (metaWindow.get_maximized() !== 0)
            return false;
        if (metaWindow.is_fullscreen && metaWindow.is_fullscreen())
            return false;

        this.cancel();

        let startRect = metaWindow.get_frame_rect();
        if (!startRect || startRect.width <= 0 || startRect.height <= 0)
            return false;

        let monIdx = metaWindow.get_monitor();
        let neighbors = this._discoverNeighbors(metaWindow, startRect, monIdx, axes, cfg.innerGap);
        if (neighbors.size === 0)
            return false;

        this._activeWindow = metaWindow;
        this._monitorIndex = monIdx;
        this._axes = axes;
        this._startRect = cloneRect(startRect);
        this._lastSourceRect = cloneRect(startRect);
        this._neighbors = neighbors;

        this._pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESIZE_POLL_MS, () => {
            return this._onPollTick();
        });

        return true;
    }

    /**
     * Called from extension's grab-op-end handler.
     */
    onGrabEnd(metaWindow) {
        if (!this._activeWindow)
            return;
        if (metaWindow && metaWindow !== this._activeWindow)
            return;

        // Final immediate sync
        this._syncNeighbors(true);

        let win = this._activeWindow;
        let monIdx = this._monitorIndex;
        let neighborsSnapshot = new Map(this._neighbors);
        let axes = this._axes;
        let startRect = this._startRect;

        this._stopPoll();
        this._activeWindow = null;
        this._neighbors.clear();

        // Schedule one short settle sync for CSD / Electron windows that finish resizing a frame later
        this._cancelSettle();
        this._settleId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 45, () => {
            this._settleId = 0;
            try {
                if (!win || win.get_compositor_private() === null)
                    return GLib.SOURCE_REMOVE;
                let finalRect = win.get_frame_rect();
                if (finalRect && startRect) {
                    this._applyToNeighborMap(finalRect, axes, neighborsSnapshot, true);
                    this._tiler.updateTiledGeometry(win, monIdx);
                    for (let entry of neighborsSnapshot.values()) {
                        if (entry.window && entry.window.get_compositor_private() !== null) {
                            this._tiler.updateTiledGeometry(entry.window, monIdx);
                        }
                    }
                }
            } catch (_e) {
                // Window may have closed
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    cancel() {
        this._stopPoll();
        this._cancelSettle();
        this._activeWindow = null;
        this._axes = null;
        this._startRect = null;
        this._lastSourceRect = null;
        this._neighbors.clear();
    }

    destroy() {
        this.cancel();
    }

    _stopPoll() {
        if (this._pollId > 0) {
            GLib.source_remove(this._pollId);
            this._pollId = 0;
        }
    }

    _cancelSettle() {
        if (this._settleId > 0) {
            GLib.source_remove(this._settleId);
            this._settleId = 0;
        }
    }

    /**
     * Discover all adjacent tiled windows sharing the moving horizontal and/or vertical seam.
     * Uses a 2-pass algorithm per axis:
     *   Pass 1: Top-most visible windows directly across the moving seam (overlapping our span).
     *   Pass 2: Same-side peers sharing the same seam coordinate that touch any Pass-1 opposite
     *           window, keeping T-junctions aligned with zero overlap.
     */
    _discoverNeighbors(sourceWin, srcRect, monIdx, axes, innerGap) {
        let ws = global.workspace_manager.get_active_workspace();
        if (!ws)
            return new Map();

        let allWins = ws.list_windows();
        let stacked = global.display.sort_windows_by_stacking(allWins);

        // Build candidate list in top-to-bottom stacking order
        let candidates = [];
        for (let i = stacked.length - 1; i >= 0; i--) {
            let w = stacked[i];
            if (!w || w === sourceWin || w.minimized)
                continue;
            if (w.get_window_type() !== Meta.WindowType.NORMAL)
                continue;
            if (w.get_maximized() !== 0)
                continue;
            if (w.is_fullscreen && w.is_fullscreen())
                continue;
            if (w.allows_resize && !w.allows_resize())
                continue;
            if (w.get_monitor() !== monIdx)
                continue;
            let fr = w.get_frame_rect();
            if (!fr || fr.width < MIN_WIN_WIDTH || fr.height < MIN_WIN_HEIGHT)
                continue;
            candidates.push({ window: w, rect: cloneRect(fr) });
        }

        let maxGap = Math.max(18, (innerGap || 0) + 12);
        let result = new Map();

        let ensureEntry = (cand) => {
            let existing = result.get(cand.window);
            if (!existing) {
                existing = {
                    window: cand.window,
                    startRect: cloneRect(cand.rect),
                    lastApplied: cloneRect(cand.rect),
                    hRole: null,
                    hDelta: 0,
                    vRole: null,
                    vDelta: 0
                };
                result.set(cand.window, existing);
            }
            return existing;
        };

        let srcRight = srcRect.x + srcRect.width;
        let srcBottom = srcRect.y + srcRect.height;

        // --- Vertical axis (resizing bottom or top edge) ---
        if (axes.bottom || axes.top) {
            let oppositeEntries = [];
            let coveredX = [];

            if (axes.bottom) {
                // Pass 1: windows directly below sourceWin's bottom edge
                for (let cand of candidates) {
                    let r = cand.rect;
                    let gap = r.y - srcBottom;
                    if (gap < -4 || gap > maxGap)
                        continue;
                    let ov = overlapLength(srcRect.x, srcRight, r.x, r.x + r.width);
                    if (ov < MIN_ORTHO_OVERLAP)
                        continue;
                    // Skip buried windows completely covered along this seam by a higher-stacked window
                    let segStart = Math.max(srcRect.x, r.x);
                    let segEnd = Math.min(srcRight, r.x + r.width);
                    if (uncoveredLength(segStart, segEnd, coveredX) < MIN_ORTHO_OVERLAP / 2)
                        continue;
                    coveredX.push([r.x, r.x + r.width]);

                    let entry = ensureEntry(cand);
                    entry.vRole = 'opposite-below';
                    entry.vDelta = gap;
                    oppositeEntries.push(cand);
                }

                // Pass 2: same-side peers whose bottom edge touches any Pass-1 opposite window
                if (oppositeEntries.length > 0) {
                    for (let cand of candidates) {
                        if (result.has(cand.window) && result.get(cand.window).vRole)
                            continue;
                        let r = cand.rect;
                        let rBottom = r.y + r.height;
                        if (Math.abs(rBottom - srcBottom) > SAME_EDGE_TOL)
                            continue;
                        let touchesOpposite = oppositeEntries.some(opp =>
                            overlapLength(r.x, r.x + r.width, opp.rect.x, opp.rect.x + opp.rect.width) >= MIN_ORTHO_OVERLAP
                        );
                        if (touchesOpposite) {
                            let entry = ensureEntry(cand);
                            entry.vRole = 'same-bottom';
                            entry.vDelta = rBottom - srcBottom;
                        }
                    }
                }
            } else if (axes.top) {
                // Pass 1: windows directly above sourceWin's top edge
                for (let cand of candidates) {
                    let r = cand.rect;
                    let rBottom = r.y + r.height;
                    let gap = srcRect.y - rBottom;
                    if (gap < -4 || gap > maxGap)
                        continue;
                    let ov = overlapLength(srcRect.x, srcRight, r.x, r.x + r.width);
                    if (ov < MIN_ORTHO_OVERLAP)
                        continue;
                    let segStart = Math.max(srcRect.x, r.x);
                    let segEnd = Math.min(srcRight, r.x + r.width);
                    if (uncoveredLength(segStart, segEnd, coveredX) < MIN_ORTHO_OVERLAP / 2)
                        continue;
                    coveredX.push([r.x, r.x + r.width]);

                    let entry = ensureEntry(cand);
                    entry.vRole = 'opposite-above';
                    entry.vDelta = gap;
                    oppositeEntries.push(cand);
                }

                // Pass 2: same-side peers whose top edge touches any Pass-1 opposite window
                if (oppositeEntries.length > 0) {
                    for (let cand of candidates) {
                        if (result.has(cand.window) && result.get(cand.window).vRole)
                            continue;
                        let r = cand.rect;
                        if (Math.abs(r.y - srcRect.y) > SAME_EDGE_TOL)
                            continue;
                        let touchesOpposite = oppositeEntries.some(opp =>
                            overlapLength(r.x, r.x + r.width, opp.rect.x, opp.rect.x + opp.rect.width) >= MIN_ORTHO_OVERLAP
                        );
                        if (touchesOpposite) {
                            let entry = ensureEntry(cand);
                            entry.vRole = 'same-top';
                            entry.vDelta = r.y - srcRect.y;
                        }
                    }
                }
            }
        }

        // --- Horizontal axis (resizing right or left edge) ---
        if (axes.right || axes.left) {
            let oppositeEntries = [];
            let coveredY = [];

            if (axes.right) {
                // Pass 1: windows directly to the right of sourceWin's right edge
                for (let cand of candidates) {
                    let r = cand.rect;
                    let gap = r.x - srcRight;
                    if (gap < -4 || gap > maxGap)
                        continue;
                    let ov = overlapLength(srcRect.y, srcBottom, r.y, r.y + r.height);
                    if (ov < MIN_ORTHO_OVERLAP)
                        continue;
                    let segStart = Math.max(srcRect.y, r.y);
                    let segEnd = Math.min(srcBottom, r.y + r.height);
                    if (uncoveredLength(segStart, segEnd, coveredY) < MIN_ORTHO_OVERLAP / 2)
                        continue;
                    coveredY.push([r.y, r.y + r.height]);

                    let entry = ensureEntry(cand);
                    entry.hRole = 'opposite-right';
                    entry.hDelta = gap;
                    oppositeEntries.push(cand);
                }

                // Pass 2: same-side peers sharing sourceWin's right edge
                if (oppositeEntries.length > 0) {
                    for (let cand of candidates) {
                        if (result.has(cand.window) && result.get(cand.window).hRole)
                            continue;
                        let r = cand.rect;
                        let rRight = r.x + r.width;
                        if (Math.abs(rRight - srcRight) > SAME_EDGE_TOL)
                            continue;
                        let touchesOpposite = oppositeEntries.some(opp =>
                            overlapLength(r.y, r.y + r.height, opp.rect.y, opp.rect.y + opp.rect.height) >= MIN_ORTHO_OVERLAP
                        );
                        if (touchesOpposite) {
                            let entry = ensureEntry(cand);
                            entry.hRole = 'same-right';
                            entry.hDelta = rRight - srcRight;
                        }
                    }
                }
            } else if (axes.left) {
                // Pass 1: windows directly to the left of sourceWin's left edge
                for (let cand of candidates) {
                    let r = cand.rect;
                    let rRight = r.x + r.width;
                    let gap = srcRect.x - rRight;
                    if (gap < -4 || gap > maxGap)
                        continue;
                    let ov = overlapLength(srcRect.y, srcBottom, r.y, r.y + r.height);
                    if (ov < MIN_ORTHO_OVERLAP)
                        continue;
                    let segStart = Math.max(srcRect.y, r.y);
                    let segEnd = Math.min(srcBottom, r.y + r.height);
                    if (uncoveredLength(segStart, segEnd, coveredY) < MIN_ORTHO_OVERLAP / 2)
                        continue;
                    coveredY.push([r.y, r.y + r.height]);

                    let entry = ensureEntry(cand);
                    entry.hRole = 'opposite-left';
                    entry.hDelta = gap;
                    oppositeEntries.push(cand);
                }

                // Pass 2: same-side peers sharing sourceWin's left edge
                if (oppositeEntries.length > 0) {
                    for (let cand of candidates) {
                        if (result.has(cand.window) && result.get(cand.window).hRole)
                            continue;
                        let r = cand.rect;
                        if (Math.abs(r.x - srcRect.x) > SAME_EDGE_TOL)
                            continue;
                        let touchesOpposite = oppositeEntries.some(opp =>
                            overlapLength(r.y, r.y + r.height, opp.rect.y, opp.rect.y + opp.rect.height) >= MIN_ORTHO_OVERLAP
                        );
                        if (touchesOpposite) {
                            let entry = ensureEntry(cand);
                            entry.hRole = 'same-left';
                            entry.hDelta = r.x - srcRect.x;
                        }
                    }
                }
            }
        }

        return result;
    }

    _onPollTick() {
        if (!this._activeWindow) {
            this._pollId = 0;
            return GLib.SOURCE_REMOVE;
        }

        this._syncNeighbors(false);
        return GLib.SOURCE_CONTINUE;
    }

    _syncNeighbors(force) {
        if (!this._activeWindow)
            return;

        let curRect;
        try {
            curRect = this._activeWindow.get_frame_rect();
        } catch (_e) {
            this.cancel();
            return;
        }
        if (!curRect)
            return;

        if (!force && this._lastSourceRect &&
            curRect.x === this._lastSourceRect.x &&
            curRect.y === this._lastSourceRect.y &&
            curRect.width === this._lastSourceRect.width &&
            curRect.height === this._lastSourceRect.height) {
            return;
        }

        this._lastSourceRect = cloneRect(curRect);
        this._applyToNeighborMap(curRect, this._axes, this._neighbors, force);
    }

    _applyToNeighborMap(curRect, axes, neighborMap, force) {
        let curLeft = curRect.x;
        let curTop = curRect.y;
        let curRight = curRect.x + curRect.width;
        let curBottom = curRect.y + curRect.height;

        for (let entry of neighborMap.values()) {
            let w = entry.window;
            if (!w || w.minimized)
                continue;

            let sr = entry.startRect;
            let newX = sr.x;
            let newY = sr.y;
            let newW = sr.width;
            let newH = sr.height;

            // Vertical adjustments
            if (entry.vRole === 'opposite-below' && axes.bottom) {
                let pinnedBottom = sr.y + sr.height;
                let targetY = Math.round(curBottom + entry.vDelta);
                let targetH = pinnedBottom - targetY;
                if (targetH < MIN_WIN_HEIGHT) {
                    targetH = MIN_WIN_HEIGHT;
                    targetY = pinnedBottom - MIN_WIN_HEIGHT;
                }
                newY = targetY;
                newH = targetH;
            } else if (entry.vRole === 'opposite-above' && axes.top) {
                let targetBottom = Math.round(curTop - entry.vDelta);
                let targetH = Math.max(MIN_WIN_HEIGHT, targetBottom - sr.y);
                newY = sr.y;
                newH = targetH;
            } else if (entry.vRole === 'same-bottom' && axes.bottom) {
                let targetBottom = Math.round(curBottom + entry.vDelta);
                let targetH = Math.max(MIN_WIN_HEIGHT, targetBottom - sr.y);
                newY = sr.y;
                newH = targetH;
            } else if (entry.vRole === 'same-top' && axes.top) {
                let pinnedBottom = sr.y + sr.height;
                let targetY = Math.round(curTop + entry.vDelta);
                let targetH = pinnedBottom - targetY;
                if (targetH < MIN_WIN_HEIGHT) {
                    targetH = MIN_WIN_HEIGHT;
                    targetY = pinnedBottom - MIN_WIN_HEIGHT;
                }
                newY = targetY;
                newH = targetH;
            }

            // Horizontal adjustments
            if (entry.hRole === 'opposite-right' && axes.right) {
                let pinnedRight = sr.x + sr.width;
                let targetX = Math.round(curRight + entry.hDelta);
                let targetW = pinnedRight - targetX;
                if (targetW < MIN_WIN_WIDTH) {
                    targetW = MIN_WIN_WIDTH;
                    targetX = pinnedRight - MIN_WIN_WIDTH;
                }
                newX = targetX;
                newW = targetW;
            } else if (entry.hRole === 'opposite-left' && axes.left) {
                let targetRight = Math.round(curLeft - entry.hDelta);
                let targetW = Math.max(MIN_WIN_WIDTH, targetRight - sr.x);
                newX = sr.x;
                newW = targetW;
            } else if (entry.hRole === 'same-right' && axes.right) {
                let targetRight = Math.round(curRight + entry.hDelta);
                let targetW = Math.max(MIN_WIN_WIDTH, targetRight - sr.x);
                newX = sr.x;
                newW = targetW;
            } else if (entry.hRole === 'same-left' && axes.left) {
                let pinnedRight = sr.x + sr.width;
                let targetX = Math.round(curLeft + entry.hDelta);
                let targetW = pinnedRight - targetX;
                if (targetW < MIN_WIN_WIDTH) {
                    targetW = MIN_WIN_WIDTH;
                    targetX = pinnedRight - MIN_WIN_WIDTH;
                }
                newX = targetX;
                newW = targetW;
            }

            let prev = entry.lastApplied;
            if (!force && prev &&
                prev.x === newX && prev.y === newY &&
                prev.width === newW && prev.height === newH) {
                continue;
            }

            entry.lastApplied = { x: newX, y: newY, width: newW, height: newH };
            try {
                w.move_resize_frame(false, newX, newY, newW, newH);
            } catch (_e) {
                // Window may have closed mid-resize
            }
        }
    }
};
