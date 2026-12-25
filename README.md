# CinnaTile v1.1.1

A modern window tiling extension (and companion panel applet) for **Cinnamon 6.x** (tested on Cinnamon 6.6 and 6.8), inspired by GNOME's [Tiling Shell](https://github.com/domferr/tilingshell) and Windows 11 Snap Layouts.

## Screenshots

<table>
  <tr>
    <td><img src="screenshots/cinnatile-applet.png" alt="CinnaTile Applet" width="400" /></td>
    <td><img src="screenshots/maximize-button-hover-snap-layouts.png" alt="Window Controls Snap Layouts" width="400" /></td>
  </tr>
  <tr>
    <td><img src="screenshots/top-edge-snap-assistant.png" alt="Top Edge Snap Assistant" width="400" /></td>
    <td><img src="screenshots/layout-editor49.png" alt="Layout Editor" width="400" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><img src="screenshots/overlay-backdrop-blur.png" alt="Overlay Backdrop Blur" width="400" /></td>
  </tr>
</table>

## Components

- **`CinnaTile@tylerlmelton`** — Core Cinnamon window tiling extension
- **`CinnaTileApplet@tylerlmelton`** — Optional companion panel applet displaying the active layout as a dynamic mini-grid icon with a visual layout switcher popup and quick actions

## Features

### Extension (`CinnaTile@tylerlmelton`)
- **Maximize-Button Hover Snap Layouts (Windows 11 Style)** — Rest your cursor over any window's Maximize/Restore button (whether floating or maximized) to pop open a floating Snap Layouts grid right underneath it. Hover any zone for a live full-screen preview; click to snap immediately.
- **Smart Adjacent Window Resizing** — Dragging any shared border or corner of a tiled window smoothly resizes adjacent tiled windows in lockstep while preserving gaps (hold `Alt` by default to resize a window independently).
- **Top-Edge Snap Assistant** — Drag any window to the top edge of any monitor to reveal a sleek layout picker bar. Drop on a zone to snap, or drop at the top edge without selecting a zone to maximize.
- **Drag-to-Tile Zone Overlay** — Hold `Ctrl` (configurable: `Ctrl`, `Alt`, `Shift`, `Super`, `Right-Click`, or `Always`) while dragging a window to display your active layout's zones.
- **Multi-Tile Spanning** — Hold `Alt` (configurable) while dragging over zones (in either the Zone Overlay or Snap Assistant) to span a window seamlessly across multiple tiles.
- **Automatic System Theme & Accent Matching** — Automatically detects and follows your current Cinnamon theme's light/dark surfaces, text, borders, and accent color in real time (with optional custom highlight colors in settings).
- **Interactive On-Screen Layout Editor** — Create, rename, duplicate, and delete custom layouts right on your desktop:
  - **Left-click** a tile to split vertically (or toggle Horizontal in the toolbar)
  - **Shift + Click** to flip split orientation on the fly
  - **Ctrl** while splitting or dragging dividers for fine 1% snapping (default 5% grid)
  - **Drag any border** between tiles to resize smoothly with live percentage dimensions
  - **Right-click** a tile or click its **`✕`** button to remove and merge it back into its neighbor
- **Window Suggestions** — After snapping a window, optionally displays a clean quick-pick card inside remaining empty tiles to snap other open windows with one click.
- **Screen-Edge & Corner Tiling** — Drag to left/right screen edges or corners to snap into halves or quarters while respecting your configured gaps.
- **Gaps & Smart Gaps** — Configurable inner gaps, outer gaps, corner radius, and optional smart gaps.
- **Frosted-Glass Overlay Backdrop Blur** — Real-time GPU Gaussian backdrop blur behind tile previews and drag-to-tile zone overlays, with a live-preview intensity slider in **Appearance → Overlay Styling**.
- **Multi-Monitor & Per-Workspace Layouts** — Independent layouts per monitor (and optionally per workspace), plus cross-monitor keyboard tiling.
- **Safe Native Tiling Override** — Optionally disables Muffin's built-in `edge-tiling` while active so previews don't fight each other, and automatically restores your previous setting when disabled.

### Companion Panel Applet (`CinnaTileApplet@tylerlmelton`)
- **Dynamic Mini-Grid Panel Icon** — Renders the active tiling layout for the panel's monitor in real time, adapting to HiDPI scaling, horizontal/vertical panels, and light/dark themes.
- **Visual Layout Switcher Popup** — Click the panel icon to view and switch between layouts with theme-matched accent highlights.
- **Quick Actions** — Open the interactive **Layout Editor** or **CinnaTile Settings** directly from the popup or right-click menu.
- **Multi-Monitor Ready** — Supports multiple instances (`max-instances: -1`), tracking each monitor's active layout independently.

## Installation

Clone the repository and run `install.sh` (installs both the extension and companion applet by default):

```bash
git clone https://github.com/tylerlmelton/CinnaTile.git
cd CinnaTile

# Install extension + companion applet:
bash install.sh

# Optional: install only one component:
bash install.sh --extension-only
bash install.sh --applet-only
```

Then:
1. Open **System Settings → Extensions** (`cinnamon-settings extensions`) and enable **CinnaTile** (`CinnaTile@tylerlmelton`).
2. *(Optional)* Open **System Settings → Applets** (`cinnamon-settings applets`) and add the **CinnaTile** companion applet to your panel.
3. Click the gear icon next to the extension to configure gaps, triggers, colors, shortcuts, or launch the **Layout Editor**.

> **Tip:** To reload Cinnamon after making changes on X11, press `Alt+F2`, type `r`, and hit `Enter`.

## Default Keyboard Shortcuts

All shortcuts can be customized in **Extensions → CinnaTile → Shortcuts**:

| Action | Default Shortcut |
| :--- | :--- |
| Tile window Left / Right / Up / Down | `Super + Alt + Arrow` |
| Span window Left / Right / Up / Down | `Super + Shift + Alt + Arrow` |
| Snap directly to Tile 1–6 | `Super + Alt + 1` … `6` |
| Untile (restore floating size) | `Super + Alt + BackSpace` |
| Center active window | `Super + Alt + C` |
| Cycle active layout | `Super + Alt + Tab` |
| Open Layout Switcher HUD | `Super + Alt + L` |
| Open Interactive Layout Editor | `Super + Alt + E` |

## Repository Structure

```text
CinnaTile/
├── install.sh                         # Installer for extension and companion applet
├── LICENSE                            # GNU GPL v3.0
├── README.md
├── CinnaTile@tylerlmelton/            # Cinnamon Extension
│   ├── metadata.json                  # Extension metadata (Cinnamon 6.0–6.8)
│   ├── settings-schema.json           # Multi-page Cinnamon Extension Settings UI
│   ├── stylesheet.css                 # St CSS styling for overlays, popups, and editors
│   ├── extension.js                   # Main lifecycle, drag loop, edge detection, keybindings
│   ├── themeAccent.js                 # Live Cinnamon theme accent color detection & palette builder
│   ├── layouts.js                     # Layout presets, gap math, multi-tile union, split/merge math
│   ├── windowTiler.js                 # Meta.Window geometry engine & tiled state tracking
│   ├── smartResizer.js                # Real-time adjacent tiled window resizing
│   ├── tilePreview.js                 # GPU-accelerated destination preview box
│   ├── tilingOverlay.js               # Full-monitor drag-to-tile zone grid
│   ├── snapAssistant.js               # Top-edge Snap Assistant bar
│   ├── maximizeHoverPopup.js          # Windows 11-style Maximize-button hover Snap Layouts popup
│   ├── windowSuggestions.js           # Quick-pick window suggestions for empty tiles
│   ├── layoutEditor.js                # Interactive on-screen Layout Editor
│   └── layoutSwitcher.js              # Visual Layout Switcher HUD
└── CinnaTileApplet@tylerlmelton/      # Companion Panel Applet
    ├── metadata.json
    ├── applet.js
    ├── stylesheet.css
    ├── icon.svg
    └── README.md
```

## License

Licensed under the [GNU General Public License v3.0](LICENSE).
