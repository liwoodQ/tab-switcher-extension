# Tab Switcher & Search Chrome Extension

A powerful, keyboard-centric Chrome extension that combines efficient tab switching with a universal search capability (Tabs + Bookmarks + History).

![Icon](icon128.png)

## Features

- **Quick Tab Switching**: Press `Alt + E` on Windows/Linux or `Command + E` on macOS (customizable) to view and switch between the 5 most recently used tabs in the current window with a visual preview.
- **Universal Search**: Press `Alt + D` on Windows/Linux or `Command + D` on macOS (customizable) to open the all-in-one search panel.
  - Search open **Tabs**
  - Search **Bookmarks**
  - Search Browsing **History**
  - Search **Web** (Google/Custom Engine) directly if no local results match
- **Keyboard Navigation**: Fully navigable via arrow keys and Enter.
- **Customizable Shortcuts**: Easily record and save your preferred keyboard shortcuts in the options page.
- **Privacy First**: All searching happens locally on your device. No data is sent to external servers (except when you explicitly choose to search the web).

## Installation (Developer Mode)

1.  Clone or download this repository.
2.  Open Chrome/Edge and navigate to `chrome://extensions` or `edge://extensions`.
3.  Enable **Developer mode** (toggle in the top right corner).
4.  Click **Load unpacked** button.
5.  Select the `tab-switcher-extension` directory from this repository.

## Usage

- **Switch Tabs**: `Alt + E` (Windows/Linux) / `Command + E` (macOS) -> Use Arrow keys to select -> Release keys, press Enter, or click a card.
- **Search**: `Alt + D` (Windows/Linux) / `Command + D` (macOS) -> Type query -> Select result -> Enter.
- The switcher and search panel are mutually exclusive: opening one closes the other.

Defaults are platform-adaptive: `Alt + E` / `Alt + D` on Windows and Linux, `Command + E` / `Command + D` on macOS. If you previously saved the old Command defaults on Windows, they are migrated automatically. Both shortcuts can be customized in the options page.

> **macOS `Command + D` one-time setup**: Chrome's `Command + D` is a menu-level "Bookmark This Tab…" shortcut that web pages cannot block. After loading or reloading the extension, open `chrome://extensions/shortcuts`, find **Open the search panel** and set it to `Command + D`. Then the extension command takes over.
>
> On Windows/Linux, `Alt + D` is already the suggested key for the **Open the search panel** command; verify or bind it at `chrome://extensions/shortcuts` if it does not work.
>
> On restricted pages (`chrome://`, Chrome Web Store) content scripts don't run, so shortcuts do nothing there.

## License

MIT
