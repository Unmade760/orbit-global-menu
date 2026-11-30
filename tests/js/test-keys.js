// open-menu-key and search-menus-key: the bar opens from the keyboard, a key
// that types text is refused, and a daemon owner handover closes popups whose
// rows belong to the old owner

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {importWithStubs, EXT_DIR} from './lib/stubbed.js';

const BUS_NAME = 'space.unmade.GlobalMenu';
const BUS_PATH = '/space/unmade/GlobalMenu';
const DAEMON_XML = `
<node>
  <interface name="space.unmade.GlobalMenu">
    <method name="WindowSwitched"><arg name="win_data" type="a{ss}" direction="in"/></method>
    <signal name="MenuTreeRequest"><arg name="request" type="s"/></signal>
    <signal name="SendMenuTree"><arg name="tree_json" type="s"/></signal>
    <method name="ActivateMenuItem"><arg name="item_path" type="s" direction="in"/></method>
    <method name="RequestMenuTree"/>
    <signal name="RequestWindowActionsSignal"/>
    <method name="ListWindowActions"><arg name="actions" type="as" direction="in"/></method>
    <signal name="ActivateWindowActionSignal"><arg name="action" type="s"/></signal>
  </interface>
</node>`;

const readSource = name => new TextDecoder().decode(GLib.file_get_contents(`${EXT_DIR}/${name}`)[1]);

// prefs row

const capture = {onCaptured: null};
globalThis.gmKeys = capture;

const ROW_ADW_STUB = `
class Row {
    constructor(props) { Object.assign(this, props); this.handlers = {}; }
    add_suffix() {}
    connect(signal, fn) { this.handlers[signal] = fn; }
}
export default {ActionRow: Row};
`;
const ROW_GTK_STUB = `
import Gtk from 'gi://Gtk?version=4.0';
class Label { set_label(text) { this.label = text; } }
export default {
    accelerator_parse: a => Gtk.accelerator_parse(a),
    accelerator_get_label: (k, m) => Gtk.accelerator_get_label(k, m),
    Label, Align: {CENTER: 3},
};
`;
const {typesText, createShortcutRow} = await importWithStubs('prefsPages/searchShortcutRow.js', {
    resources: {
        'resource:///gm-keys/Adw.js': ROW_ADW_STUB,
        'resource:///gm-keys/Gtk.js': ROW_GTK_STUB,
        'resource:///gm-keys/Gdk.js': "import Gdk from 'gi://Gdk?version=4.0';\nexport default Gdk;\n",
    },
    locals: {
        'prefsPages/searchShortcutRow.js': readSource('prefsPages/searchShortcutRow.js')
            .replace(/'gi:\/\/(Adw|Gtk|Gdk)'/g, "'resource:///gm-keys/$1.js'"),
        'prefsPages/shortcutCapture.js':
            'export function captureShortcut({onCaptured}) { globalThis.gmKeys.onCaptured = onCaptured; }\n',
        'i18n.js': 'export const _ = s => s;\n',
    },
});

test('a bare or shift letter, digit, space or return types text', () => {
    for (const accel of ['a', '<Shift>a', '1', 'space', '<Shift>space', 'Return', 'Left'])
        assert.equal(typesText(accel), true, accel);
});

test('a chord with ctrl, alt or super or a function key does not', () => {
    for (const accel of ['<Super><Alt>space', '<Control>a', '<Alt>F10', 'F10', '<Shift>F10', 'F1', 'F24', '<Super>a'])
        assert.equal(typesText(accel), false, accel);
});

function rowWithSettings(value) {
    const settings = {
        values: {'open-menu-key': value},
        get_strv(key) { return this.values[key]; },
        set_strv(key, v) { this.values[key] = v; },
        connect: () => 1,
        disconnect() {},
    };
    const row = createShortcutRow({settings, window: null, key: 'open-menu-key', title: 'Open', subtitle: 'sub'});
    row.handlers.activated();
    return {settings, row};
}

test('the row refuses a bare letter, keeps the old key and says why', () => {
    const {settings, row} = rowWithSettings(['F10']);
    capture.onCaptured('a');
    assert.deepEqual(settings.values['open-menu-key'], ['F10']);
    assert.ok(row.subtitle.includes('needs Ctrl, Alt or Super'), row.subtitle);
    row.handlers.activated();
    capture.onCaptured('<Control>F10');
    assert.deepEqual(settings.values['open-menu-key'], ['<Control>F10']);
    assert.equal(row.subtitle, 'sub');
});

test('the row saves a bare function key and clears on backspace', () => {
    const {settings} = rowWithSettings([]);
    capture.onCaptured('F10');
    assert.deepEqual(settings.values['open-menu-key'], ['F10']);
    capture.onCaptured(null);
    assert.deepEqual(settings.values['open-menu-key'], []);
});

test('the schema ships open-menu-key with no default key', () => {
    const xml = readSource('schemas/org.gnome.shell.extensions.global-menu.gschema.xml');
    assert.ok(/<key type="as" name="open-menu-key">\s*<default>\[\]<\/default>/.test(xml));
});

// extension

class Emitter {
    constructor() {
        this._handlers = new Map();
        this._nextId = 1;
    }

    connect(signal, fn) {
        this._handlers.set(this._nextId, {signal, fn});
        return this._nextId++;
    }

    disconnect(id) {
        this._handlers.delete(id);
    }

    connectObject(signal, fn, owner) {
        this._handlers.get(this.connect(signal, fn)).owner = owner;
    }

    disconnectObject(owner) {
        for (const [id, h] of this._handlers) {
            if (h.owner === owner)
                this._handlers.delete(id);
        }
    }

    emit(signal, ...args) {
        for (const h of [...this._handlers.values()]) {
            if (h.signal === signal)
                h.fn(this, ...args);
        }
    }
}

const t = globalThis.gmTest = {
    events: [],
    keybindings: new Map(),
    leftBox: [],
    display: new Emitter(),
    stage: new Emitter(),
    settings: Object.assign(new Emitter(), {
        values: {'enable-fallback-menu': false, 'desktop-label': '', 'shortcut-menus-enabled': true,
            'debug-shortcut-menus': false, 'shortcut-disabled-apps': [], 'hide-app-name': false},
        get_boolean(k) { return this.values[k]; },
        get_strv(k) { return this.values[k]; },
        get_string(k) { return this.values[k]; },
    }),
    tracker: {focus_app: null, get_window_app: win => win?.app ?? null},
};
globalThis.global = {display: t.display, stage: t.stage};

const MAIN_STUB = `
const t = globalThis.gmTest;
const emitter = () => ({connect: () => 1, disconnect() {}});
export const overview = emitter();
export const sessionMode = emitter();
export const screenShield = null;
export const panel = Object.assign(emitter(), {_leftBox: {get_children: () => t.leftBox}});
export const actionMode = 1;
export const wm = {
    addKeybinding: (name, settings, flags, modes, handler) => t.keybindings.set(name, handler),
    removeKeybinding: name => t.keybindings.delete(name),
};
`;
const MENU_BAR_BUTTON_STUB = `
export const isAnyMenuOpen = () => false;
export const setMenuOpenedHandler = () => {};
export class MenuBarButton {
    constructor() {
        this.menu = {isOpen: false, close() { this.isOpen = false; }};
        globalThis.gmTest.appButton = this;
    }
    setLabel() {}
    setItems() {}
    destroy() {}
}
`;
const NATIVE_STUB = `
export class NativeMenu {
    trackAppButton() {}
    invalidate() {}
    setItems() {}
    clear() {}
    appMenuSource() { return null; }
    hasMenus() { return false; }
    searchMenus() { return []; }
    closeAllMenus() { globalThis.gmTest.events.push('native.closeAll'); }
    destroy() {}
}
export const hasBarMenus = () => false;
`;
const SHORTCUT_STUB = `
export class ShortcutMenu {
    setMapping() {}
    hasMenus() { return false; }
    searchMenus() { return []; }
    appMenuSource() { return null; }
    closeAllMenus() {}
    destroy() {}
}
`;
const STORE_STUB = `
export class ShortcutStore {
    constructor() { this.warnings = []; }
    loadAsync() { return new Promise(() => {}); }
    resolveMapping() { return null; }
}
`;

const {default: GlobalMenuExtension} = await importWithStubs('extension.js', {
    resources: {
        'resource:///gm-keys/Shell.js':
            'export default {WindowTracker: {get_default: () => globalThis.gmTest.tracker}, ActionMode: {NORMAL: 1}};\n',
        'resource:///gm-keys/Meta.js':
            'export default {WindowClientType: {WAYLAND: 0, X11: 1}, KeyBindingFlags: {IGNORE_AUTOREPEAT: 16}, is_wayland_compositor: () => true};\n',
        'resource:///org/gnome/shell/extensions/extension.js': `
export class Extension {
    constructor() { this.uuid = 'test@uuid'; this.dir = {get_child: () => null}; }
    getSettings() { return globalThis.gmTest.settings; }
}
`,
        'resource:///org/gnome/shell/ui/main.js': MAIN_STUB,
    },
    locals: {
        'extension.js': readSource('extension.js')
            .replace("'gi://Shell'", "'resource:///gm-keys/Shell.js'")
            .replace("'gi://Meta'", "'resource:///gm-keys/Meta.js'"),
        'appearance.js': 'export function createManager() { return {destroy() {}}; }\n',
        'daemon.js': 'export class DaemonManager { start() {} destroy() {} }\n',
        'fallbackMenu.js': 'export class FallbackMenu {}\n',
        'menuBarButton.js': MENU_BAR_BUTTON_STUB,
        'nativeMenu.js': NATIVE_STUB,
        'panelBar.js': 'export function addBarButton() {}\n',
        'shortcutMenu.js': SHORTCUT_STUB,
        'shortcutStore.js': STORE_STUB,
        'windowActions.js': 'export class WindowActions {}\nexport function cancelPendingActions() {}\n',
        'menuSearch.js': 'export class MenuSearch { toggle() {} close() {} refresh() {} destroy() {} }\n',
    },
});

function wait(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

async function until(cond, what) {
    const end = GLib.get_monotonic_time() + 3000 * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > end)
            throw new Error(`timed out waiting for ${what}`);
        // eslint-disable-next-line no-await-in-loop
        await wait(10);
    }
}

function barButton(name, {ours = true, mapped = true, reactive = true, refuses = false} = {}) {
    const button = {
        _globalMenuButton: ours,
        mapped,
        reactive,
        menu: {
            isOpen: false,
            toggle() {
                if (!refuses)
                    this.isOpen = !this.isOpen;
                t.events.push(`toggle ${name}`);
            },
        },
    };
    return {first_child: button};
}

const toggles = () => t.events.filter(e => e.startsWith('toggle '));

function withExtension(body) {
    const ext = new GlobalMenuExtension();
    ext.enable();
    return Promise.resolve(body(ext)).finally(() => ext.disable());
}

test('the open key is bound on enable, removed on disable and opens the first visible menu', async () => {
    t.events = [];
    t.leftBox = [
        barButton('activities', {ours: false}),
        barButton('name', {mapped: false}),
        barButton('empty name', {refuses: true}),
        barButton('dimmed', {reactive: false}),
        barButton('File'),
        barButton('Edit'),
    ];
    await withExtension(() => {
        assert.ok(t.keybindings.has('open-menu-key'));
        t.keybindings.get('open-menu-key')();
        assert.deepEqual(toggles(), ['toggle empty name', 'toggle File']);
        assert.equal(t.leftBox[4].first_child.menu.isOpen, true);
        assert.equal(t.leftBox[5].first_child.menu.isOpen, false);
    });
    assert.equal(t.keybindings.has('open-menu-key'), false);
    assert.equal(t.keybindings.has('search-menus-key'), false);
});

test('the open key does nothing on a bar with no menus', async () => {
    t.events = [];
    t.leftBox = [barButton('activities', {ours: false})];
    await withExtension(() => t.keybindings.get('open-menu-key')());
    assert.deepEqual(toggles(), []);
});

function ownName(connection, flags) {
    const object = Gio.DBusExportedObject.wrapJSObject(DAEMON_XML, {
        WindowSwitchedAsync: (args, inv) => inv.return_value(null),
        RequestMenuTreeAsync: (args, inv) => inv.return_value(null),
    });
    object.export(connection, BUS_PATH);
    const id = Gio.bus_own_name_on_connection(connection, BUS_NAME, flags, null, null);
    return () => {
        Gio.bus_unown_name(id);
        object.unexport();
    };
}

test('a daemon owner handover with no gap closes the name and native popups', async () => {
    t.events = [];
    t.leftBox = [];
    const second = Gio.DBusConnection.new_for_address_sync(
        Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION, null),
        Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
        null, null);
    const stopFirst = ownName(Gio.DBus.session, Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT);
    let stopSecond = null;
    try {
        await withExtension(async ext => {
            const proxy = ext._menubar._proxy;
            await until(() => proxy.nameOwner === Gio.DBus.session.get_unique_name(), 'the first owner');
            t.appButton.menu.isOpen = true;
            t.events = [];
            const owners = [];
            proxy._proxy.connect('notify::g-name-owner', () => owners.push(proxy.nameOwner));
            stopSecond = ownName(second, Gio.BusNameOwnerFlags.REPLACE);
            await until(() => proxy.nameOwner === second.get_unique_name(), 'the second owner');
            assert.ok(!owners.includes(null), 'no gap between owners');
            assert.equal(t.appButton.menu.isOpen, false, 'name popup closed');
            assert.ok(t.events.includes('native.closeAll'), 'native popups closed');
        });
    } finally {
        stopSecond?.();
        stopFirst();
        second.close_sync(null);
        await wait(50);
    }
});

await run();
