# Orbit Global Menu

A menu bar for GNOME. The focused application's menus move out of its window
and into the top panel.

GNOME has no global menu, and most applications no longer export one, so the
extension falls back twice before giving up:

1. Applications that publish a menu over D-Bus get their real one, with
   working checkmarks and greyed-out items. A companion daemon called
   `global-menu` reads it and sends it to the extension as JSON.
2. For 292 applications that publish nothing, the extension ships a menu built
   from the app's documented keyboard shortcuts. Clicking an item sends that
   key combination to the window. This is how an Electron app gets a menu bar
   on Wayland unless you switch on its own export (see
   [docs/enabling-menus.md](docs/enabling-menus.md)).
3. Everything else gets window, workspace and session actions, so the bar is
   never empty.

Steps 2 and 3 need nothing but GNOME Shell. Step 1 is the only part with
dependencies, and it is optional.

## Installing the extension

Needs GNOME Shell 48 to 51. Wayland on every version; Xorg only on 48 (Debian 13).
Nothing else.

```sh
git clone https://github.com/Unmade760/orbit-global-menu.git
cd orbit-global-menu
cp -r 'global-menu@unmade.space' ~/.local/share/gnome-shell/extensions/
glib-compile-schemas ~/.local/share/gnome-shell/extensions/'global-menu@unmade.space'/schemas
```

Log out and back in. GNOME Shell cannot load a new extension into a running
Wayland session. Then:

```sh
gnome-extensions enable global-menu@unmade.space
```

The menu bar should appear as soon as you focus a window.

## Installing the daemon

Skip this unless you want the menus applications export themselves. Without
it the extension still works, and says so once in the journal instead of
failing.

### Fedora

```sh
sudo dnf install git python3-pip python3-setuptools python3-wheel python3-gobject python3-dbus gtk3
git clone https://github.com/Unmade760/orbit-global-menu.git
cd orbit-global-menu
python3 -m pip install --user --no-build-isolation --no-deps .
```

The trailing dot installs from the current repository directory; do not omit
it. The flags use the system build tools and avoid downloading dependencies
already installed through dnf.

Fedora has no `appmenu-gtk3-module`, so GTK 3 apps with an in-window menubar
stay on the shortcut menu.

### Debian 13 and Ubuntu 26.04

Debian and Ubuntu mark the system Python as externally managed (PEP 668), so
`pip install --user .` fails there with `externally-managed-environment`. Build
the package and let `apt` install its dependencies:

```sh
sudo apt install git make python3-setuptools
git clone https://github.com/Unmade760/orbit-global-menu.git
cd orbit-global-menu
make build
sudo apt install ./global-menu_*.deb
```

`make build` writes `global-menu_<version>_all.deb` into the repository.
`apt install` then pulls in `python3-gi`, `python3-dbus`, `gir1.2-gtk-3.0` and
`appmenu-gtk3-module`, and the package loads that module into GTK 3 apps
from the next login, which moves their in-window menubar to the panel. Once
it is installed, `make clean` removes the build files and the `.deb`.

### Arch

```sh
sudo pacman -S --needed base-devel git python-setuptools python-wheel
git clone https://github.com/Unmade760/orbit-global-menu.git
cd orbit-global-menu
makepkg -si
```

Run `makepkg` as a regular user. It builds `python-global-menu`, pulls in
`python-gobject`, `python-dbus`, `gtk3` and `appmenu-gtk-module`, installs the
package, and loads the GTK module from the next login.
makepkg fetches the source from GitHub, so it builds the published repository, not local changes in the clone. It has not been run on Arch.

### After installing

Nothing goes in autostart. The extension searches PATH then `~/.local/bin`,
starts `global-menu` when nobody owns its bus name, and stops the process it
started when it is disabled.

Log out and back in so the session picks up the installed daemon and
environment. To start it now without logging out:

```sh
global-menu &
```

If `~/.local/bin` is not yet on your PATH, run `~/.local/bin/global-menu &`
instead.

To check that the daemon is running and owns its bus name:

```sh
gdbus call --session --dest org.freedesktop.DBus --object-path /org/freedesktop/DBus --method org.freedesktop.DBus.NameHasOwner space.unmade.GlobalMenu
```

When running, it returns:

```
(true,)
```

You can also check the process with `pgrep -l global-menu`. If the daemon is
absent or only the fallback menu appears, run `global-menu` in a terminal to see
why it exits, or check the journal with `journalctl -b /usr/bin/gnome-shell`.

On Xorg only, Bamf improves window matching and Keybinder enables the
Ctrl+Super+Space menu search. Both are optional and do nothing on Wayland. The
deb recommends `gir1.2-bamf-3`, `bamfdaemon` and `gir1.2-keybinder-3.0`; on
Fedora the packages are `bamf` and `keybinder3`, on Arch `bamf` and
`libkeybinder3`.
Packaging for Arch and Debian is in
`PKGBUILD` and `debian/`.

## Which applications export a menu

Few do by default, and what an app needs depends on its toolkit. Applications
that publish nothing get the shortcut menu below, so the bar is never empty.

| Toolkit | Exports a menu | Switch |
| --- | --- | --- |
| GTK 3 and 4 using `gtk_application_set_menubar` | Yes, on Wayland and Xorg | none |
| GTK 3 with an in-window `GtkMenuBar` | Through `appmenu-gtk3-module`, not tested end to end | load the module for that app; Debian, Ubuntu and Arch only |
| Qt 5 and 6 | Under XWayland or Xorg, not on native Wayland | `QT_QPA_PLATFORM=xcb` |
| Electron | Under XWayland or Xorg | `--ozone-platform=x11`; VS Code also `window.titleBarStyle` native |
| Chrome and Chromium | Under XWayland or Xorg | `--ozone-platform=x11` |
| Firefox | Under XWayland or Xorg, not in the Flathub build | `widget.gtk.global-menu.enabled` and `MOZ_ENABLE_WAYLAND=0` |
| LibreOffice | Yes, with its GTK 3 plugin | none |
| JetBrains IDEs and Java Swing | No | none, shortcut menu only |

Qt, Electron, Chrome, Chromium and Firefox register their menu with a
registrar on the session bus, which the daemon provides. Start those apps after
the extension is enabled. The exact steps, per-app launcher overrides and the
Flatpak permissions are in [docs/enabling-menus.md](docs/enabling-menus.md).

## Shortcut menus

The built-in mappings live in
`global-menu@unmade.space/shortcuts/apps`. Each is one JSON file naming
the application, the identifiers it is recognised by, and its menus.

Preferences has an editor for them: pick an application, click the shortcut
button on an item, and press the combination the way GNOME Settings does it.
Editing a built-in writes a copy to
`~/.config/global-menu/shortcuts/apps` and leaves the built-in alone.
Individual applications can be switched off from the same list.

The file format is written up in [docs/shortcut-mappings.md](docs/shortcut-mappings.md).

## Search in menus

Press **Super+Alt+Space** and type what you want. Words match the item or
its menu in any order, so `export png` finds **PNG** under **File › Export
As**. Initials (`sa` for **Save As**), small typos, missing accents and a few
common other names (`settings` for **Preferences**) work too. Matched letters
are bold, with the menu path and shortcut beside each result. Up and Down
move, Page Up and Page Down jump, Enter or a click runs the item. Escape
clears the text, then closes; clicking outside or the shortcut again closes
it too. Items you ran from search can rank higher next time and show before you
type. Change or clear the shortcut under **General → Menus → Search the
menus**.

Search covers the focused application's exported menus and any applicable
shortcut mapping. Exported commands require an up-to-date companion daemon
and appear once it has sent the menu for that window. While menus are still
arriving the list says so and fills in without losing what you typed. The
popup uses your shell theme and gets Blur my Shell's popup blur when that is
on.

## Keyboard navigation

Set a shortcut under **General → Menus → Open the menus** to reach the bar
from the keyboard. **F10** works like Unity, but GNOME then takes F10 from
every app, so terminal programs such as htop and mc lose it. The shortcut is
off until you set one. It opens the first menu; Left and Right move between
menus, Up and Down move inside one, Enter runs the item and Escape closes the
menu and returns to the window.

Both shortcuts need Ctrl, Alt or Super unless they are a function key:
Preferences refuses a plain letter or Shift plus a letter, because GNOME would
take that key from every app.

## Preferences

General turns the shortcut menus or the generic fallback off. With fallback
off, the app-name button still appears for apps with exported or shortcut
menus. **Desktop label** changes the button text shown when no app is focused.
Clear the field to use the translated default, **Desktop**. Applications holds
the mapping list and its editor.

When an exported menu or a shortcut mapping has a single top-level menu named
after the focused app and that menu has items, its separate button goes away
and its items move into the app-name menu, after any GTK app menu and before
New Window, Hide and Quit. With **Hide App Name** on, the menu keeps its own
button.

Appearance covers popup translucency, corner radius, the pointer arrow, button
spacing, font size, and whether the workspace pill stays in the panel. It can
also blur what is behind a popup, which needs
[Blur My Shell](https://extensions.gnome.org/extension/3193/blur-my-shell/)
installed and does nothing without it.

Under Appearance → Menu Bar, **App name width** gives the app or desktop
label a fixed width in pixels so changes to its text keep the following menu
buttons in place. Long names end in an ellipsis. The default of 0 sizes the
label to its text.

## Translations

The preferences window, the fallback menu and the window menu are translated
through gettext. Simplified Chinese (`zh_CN`), Russian (`ru`), Dutch (`nl`) and
Spanish (`es`) are included. Menus an app exports arrive in the app's own
language. The curated shortcut menus are English for now.

To add a language, copy `po/global-menu.pot` to `po/<lang>.po`, translate it,
and run `tools/i18n.sh`, which compiles it into the extension's `locale/`
folder.

## Credits

The daemon and the D-Bus plumbing come from
[Fildem](https://github.com/gonzaarcr/Fildem), which is itself a fork of
gnomehud. Reading an application's exported menu off the bus is that project's
work.

The generic fallback menu is adapted from Global Menu for GNOME
(`globalmenu@ShiroOSL.github.io`).

## License

GPL-3.0-or-later. See [LICENSE.txt](LICENSE.txt).
