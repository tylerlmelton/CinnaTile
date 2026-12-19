# CinnaTile Companion Applet v1.0.0 (`CinnaTileApplet@tylerlmelton`)

Companion panel applet for the **CinnaTile** (`CinnaTile@tylerlmelton`) Cinnamon window tiling extension.

## Features

- **Dynamic Mini-Grid Panel Icon** — Renders the active tiling layout for the panel's monitor in real time, automatically adapting to HiDPI scaling, horizontal/vertical panels, and light/dark themes.
- **Visual Layout Switcher Popup** — Click the panel icon to view and switch between your configured layouts with theme-matched accent highlights.
- **Quick Actions** — Open the interactive **Layout Editor** or **CinnaTile Settings** directly from the popup or right-click context menu.
- **Multi-Monitor Ready** — Supports multiple instances (`max-instances: -1`), tracking each monitor's active layout independently.
- **Fluent Tray & Controls Integration** — Automatically docks inline between tray icons and Quick Settings when `fluent-tray-and-controls@tylerlmelton` is present on the same monitor, and falls back cleanly to its own panel slot during Panel Edit Mode or when used standalone.
