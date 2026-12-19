#!/usr/bin/env bash
set -euo pipefail

EXT_UUID="CinnaTile@tylerlmelton"
APPLET_UUID="CinnaTileApplet@tylerlmelton"

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_SRC="${SRC_DIR}/${EXT_UUID}"
APPLET_SRC="${SRC_DIR}/${APPLET_UUID}"

EXT_DEST="${HOME}/.local/share/cinnamon/extensions/${EXT_UUID}"
APPLET_DEST="${HOME}/.local/share/cinnamon/applets/${APPLET_UUID}"

SYMLINK=0
INSTALL_EXT=1
INSTALL_APPLET=1

for arg in "$@"; do
    case "${arg}" in
        --symlink)
            SYMLINK=1
            ;;
        --extension-only)
            INSTALL_APPLET=0
            ;;
        --applet-only)
            INSTALL_EXT=0
            ;;
        -h|--help)
            echo "Usage: bash install.sh [--symlink] [--extension-only | --applet-only]"
            echo ""
            echo "Options:"
            echo "  --symlink         Symlink into ~/.local/share/cinnamon/ (for development)"
            echo "  --extension-only  Install only the CinnaTile extension"
            echo "  --applet-only     Install only the companion panel applet"
            exit 0
            ;;
        *)
            echo "Unknown option: ${arg}" >&2
            exit 1
            ;;
    esac
done

install_xlet() {
    local name="$1"
    local src="$2"
    local dest="$3"

    if [ ! -d "${src}" ]; then
        echo "Source directory not found: ${src}" >&2
        exit 1
    fi

    mkdir -p "$(dirname "${dest}")"

    if [ -L "${dest}" ] || [ -e "${dest}" ]; then
        echo "Removing existing ${dest}..."
        rm -rf "${dest}"
    fi

    if [ "${SYMLINK}" -eq 1 ]; then
        ln -s "${src}" "${dest}"
        echo "Symlinked ${name}: ${src} -> ${dest}"
    else
        cp -a "${src}" "${dest}"
        echo "Installed ${name} to ${dest}"
    fi
}

if [ "${INSTALL_EXT}" -eq 1 ]; then
    install_xlet "${EXT_UUID}" "${EXT_SRC}" "${EXT_DEST}"
fi

if [ "${INSTALL_APPLET}" -eq 1 ]; then
    install_xlet "${APPLET_UUID}" "${APPLET_SRC}" "${APPLET_DEST}"
fi

echo ""
echo "Next steps:"
if [ "${INSTALL_EXT}" -eq 1 ]; then
    echo "  1. Open System Settings -> Extensions (or run: cinnamon-settings extensions)"
    echo "     and enable 'CinnaTile'."
fi
if [ "${INSTALL_APPLET}" -eq 1 ]; then
    echo "  2. (Optional) Open System Settings -> Applets (or run: cinnamon-settings applets)"
    echo "     and add the 'CinnaTile' companion panel applet."
fi
echo "  3. If Cinnamon was already running and you don't see changes yet, reload Cinnamon:"
echo "     Press Alt+F2, type 'r', and press Enter (X11) or log out and back in."
