// MenuBar and DaemonProxy in extension.js, driven through enable() and
// disable(). The shell is replaced by recording doubles; the daemon is a real
// D-Bus object on the test's own session bus (tools/checks/unit.sh runs every
// test under dbus-run-session), so proxy init, name ownership and error
// replies are GDBus's own.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {importWithStubs, EXT_DIR} from './lib/stubbed.js';

const BUS_NAME = 'space.unmade.GlobalMenu';
const BUS_PATH = '/space/unmade/GlobalMenu';

// The daemon's side of the interface extension.js declares
const DAEMON_XML = `
<node>
  <interface name="space.unmade.GlobalMenu">
    <method name="WindowSwitched"><arg name="win_data" type="a{ss}" direction="in"/></method>
    <signal name="MenuTreeRequest"><arg name="request" type="s"/></signal>
    <signal name="SendMenuTree"><arg name="tree_json" type="s"/></signal>
    <method name="ActivateMenuItem"><arg name="item_path" type="s" direction="in"/></method>
    <method name="ActivateSearchItem"><arg name="request" type="s" direction="in"/><arg name="item_path" type="s" direction="in"/></method>
    <method name="RequestMenuTree"/>
    <signal name="RequestWindowActionsSignal"/>
    <method name="ListWindowActions"><arg name="actions" type="as" direction="in"/></method>
    <signal name="ActivateWindowActionSignal"><arg name="action" type="s"/></signal>
  </interface>
</node>`;

// Meta.WindowClientType, copied from mutter src/meta/window.h. The same
// values in 48.8 and 51.0 (/home/ravi/src/gnome/versions/mutter-*).
const CLIENT_WAYLAND = 0;
const CLIENT_X11 = 1;

// Everything the shell would call back into, plus a record of what the
// extension did to its menus
class Emitter {
    constructor() {
        this._handlers = new Map();
        this._nextId = 1;
    }

    connect(signal, fn) {
        const id = this._nextId++;
        this._handlers.set(id, {signal, fn});
        return id;
    }

    disconnect(id) {
        // GObject prints a critical for this
        if (!this._handlers.delete(id))
            throw new Error(`no handler with id ${id}`);
    }

    // the shell adds these to every gobject and one signal per call is enough here
    connectObject(signal, fn, owner) {
        const id = this.connect(signal, fn);
        this._handlers.get(id).owner = owner;
    }

    disconnectObject(owner) {
        for (const [id, {owner: o}] of this._handlers) {
            if (o === owner)
                this._handlers.delete(id);
        }
    }

    emit(signal, ...args) {
        for (const {signal: s, fn} of [...this._handlers.values()]) {
            if (s === signal)
                fn(this, ...args);
        }
    }

    get handlerCount() {
        return this._handlers.size;
    }
}

class FakeSettings extends Emitter {
    constructor() {
        super();
        this.values = {
            'enable-fallback-menu': true,
            'desktop-label': '',
            'shortcut-menus-enabled': true,
            'debug-shortcut-menus': false,
            'shortcut-disabled-apps': [],
        };
    }

    get_boolean(key) {
        return this.values[key];
    }

    get_strv(key) {
        return this.values[key];
    }

    get_string(key) {
        return this.values[key];
    }
}

const t = globalThis.gmTest = {
    Emitter,
    focus,
    display: new Emitter(),
    stage: new Emitter(),
    overview: new Emitter(),
    panel: new Emitter(),
    sessionMode: new Emitter(),
    screenShield: new Emitter(),
    settings: new FakeSettings(),
    tracker: {
        focus_app: null,
        get_window_app: win => win.app,
    },
    mapping: null,
    loads: [],
    nativeProxy: null,
    events: [],
    inputsAtDestroy: [],
    keybindings: new Map(),
    searchMenus: null,
    searchGuard: null,
    searchOptions: null,
    event(name) {
        this.events.push(name);
        if (name.endsWith('.destroy'))
            this.inputsAtDestroy.push([name, liveInputs()]);
    },
};
globalThis.global = {display: t.display, stage: t.stage};

function liveInputs() {
    return [t.display, t.stage, t.overview, t.panel, t.sessionMode, t.screenShield]
        .reduce((count, emitter) => count + emitter.handlerCount, 0);
}

const FALLBACK_STUB = `
export class FallbackMenu {
    constructor() { globalThis.gmTest.event('fallback.new'); }
    setWindow(win) { globalThis.gmTest.fallbackWindow = win; }
    setNativeMenusPresent(present, immediate) { globalThis.gmTest.event('fallback.present ' + present + (immediate ? ' immediate' : '')); }
    setBlank(blank) { if (blank) globalThis.gmTest.event('fallback.blank'); }
    closeAllMenus() { globalThis.gmTest.event('fallback.closeAll'); }
    destroy() { globalThis.gmTest.event('fallback.destroy'); }
}
`;
const MENU_BAR_BUTTON_STUB = `
export const isAnyMenuOpen = () => globalThis.gmTest.menuOpen;
export const setMenuOpenedHandler = handler => { globalThis.gmTest.menuOpenedHandler = handler; };
export class MenuBarButton {
    constructor(label) {
        this.label = label;
        this.menu = {isOpen: false, close() { this.isOpen = false; }};
        globalThis.gmTest.appButton = this;
        globalThis.gmTest.event('appName.new');
    }
    setLabel(label) { this.label = label; }
    setItems(items) { this.items = items; }
    destroy() {
        globalThis.gmTest.settings.disconnectObject(this);
        globalThis.gmTest.event('appName.destroy');
    }
}
`;
const NATIVE_STUB = `
import {partitionAppMenu} from './appMenuPartition.js';
import {stripMnemonic} from './menuLabels.js';

export class NativeMenu {
    constructor(proxy, uuid, onMenusChanged) {
        this._items = [];
        this._onMenusChanged = onMenusChanged;
        globalThis.gmTest.nativeProxy = proxy;
        globalThis.gmTest.event('native.new');
    }
    trackAppButton() {}
    invalidate() {}
    setItems(items, foldName) {
        this._items = items;
        this._foldName = foldName;
        globalThis.gmTest.event('native.setItems ' + items.map(i => i.label).join(','));
        this._onMenusChanged(this.appMenuSource());
    }
    clear() {
        this._items = [];
        globalThis.gmTest.event('native.clear');
        this._onMenusChanged(null);
    }
    appMenuSource() {
        const app = this._items.find(i => i.appMenu) ?? this._partition().folded;
        return app ? () => app.children : null;
    }
    hasMenus() { return this._partition().kept.length > 0; }
    _partition() {
        return partitionAppMenu(this._items.filter(i => !i.appMenu && !i.separator && i.label),
            this._foldName, i => stripMnemonic(i.label), i => i.children);
    }
    searchMenus(nodes, appName, activate) {
        return nodes.map(i => ({label: appName + ' ' + i.label, key: i.key, accel: i.accel, submenu: i.submenu,
            onActivate: (dispatched, revision) => activate(i.key, dispatched, revision)}));
    }
    closeAllMenus() {}
    destroy() { globalThis.gmTest.event('native.destroy'); }
}
export const hasBarMenus = nodes => nodes.some(n => !n.appMenu && !n.separator && n.label);
`;
const SHORTCUT_STUB = `
import {partitionAppMenu} from './appMenuPartition.js';

export class ShortcutMenu {
    constructor(uuid, onMenusChanged) {
        this._menus = [];
        this._folded = null;
        this._onMenusChanged = onMenusChanged;
        globalThis.gmTest.event('shortcuts.new');
    }
    setMapping(mapping, foldName) {
        const {kept, folded} = partitionAppMenu(mapping?.menus ?? [], foldName, m => m.label, m => m.items);
        this._menus = kept;
        this._folded = folded;
        globalThis.gmTest.event('shortcuts.setMapping ' + (mapping ? mapping.app : null));
        this._onMenusChanged();
    }
    hasMenus() { return this._menus.length > 0; }
    searchMenus(mapping, canActivate) {
        globalThis.gmTest.searchGuard = canActivate;
        return mapping?.menus?.length ? [{label: 'mapped ' + mapping.app, children: []}] : [];
    }
    appMenuSource() { return this._folded ? () => this._folded.items : null; }
    closeAllMenus() {}
    destroy() { globalThis.gmTest.event('shortcuts.destroy'); }
}
`;
const APPEARANCE_STUB = `
export function createManager() {
    globalThis.gmTest.event('appearance.new');
    return {destroy() { globalThis.gmTest.event('appearance.destroy'); }};
}
`;
const DAEMON_STUB = `
export class DaemonManager {
    start() { globalThis.gmTest.event('daemon.start'); }
    destroy() { globalThis.gmTest.event('daemon.destroy'); }
}
`;
const STORE_STUB = `
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

export class ShortcutStore {
    constructor() { this.warnings = []; }
    load() { globalThis.gmTest.event('store.load'); }
    // Settles when the test says so, or rejects once the load is cancelled
    loadAsync(cancellable) {
        globalThis.gmTest.event('store.loadAsync');
        return new Promise((resolve, reject) => {
            globalThis.gmTest.loads.push({cancellable, resolve});
            cancellable.connect(() => reject(new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED, 'cancelled')));
        });
    }
    resolveMapping() { globalThis.gmTest.event('store.resolve'); return globalThis.gmTest.mapping; }
}
`;
const SEARCH_STUB = `
export class MenuSearch {
    constructor(getMenus, _action, options) {
        globalThis.gmTest.searchMenus = getMenus;
        globalThis.gmTest.searchOptions = options;
        globalThis.gmTest.event('search.new');
    }
    toggle() { globalThis.gmTest.event('search.toggle'); }
    close() { globalThis.gmTest.event('search.close'); }
    refresh() { globalThis.gmTest.event('search.refresh'); }
    destroy() { globalThis.gmTest.event('search.destroy'); }
}
`;
const WINDOW_ACTIONS_STUB = `
export class WindowActions { getActions() { return []; } doAction() {} }
export function cancelPendingActions() {}
`;

// gi://Shell and gi://Meta load only inside a running shell, so they are
// pointed at stubs the same way resource:/// imports are
const readSource = name => new TextDecoder().decode(GLib.file_get_contents(`${EXT_DIR}/${name}`)[1]);
const extensionSource = readSource('extension.js')
    .replace("'gi://Shell'", "'resource:///gm-test/Shell.js'")
    .replace("'gi://Meta'", "'resource:///gm-test/Meta.js'");

const extensionStubs = {
    resources: {
        'resource:///gm-test/Shell.js':
            'export default {WindowTracker: {get_default: () => globalThis.gmTest.tracker}, ActionMode: {NORMAL: 1}};\n',
        'resource:///gm-test/Meta.js':
            `export default {WindowClientType: {WAYLAND: ${CLIENT_WAYLAND}, X11: ${CLIENT_X11}},
                KeyBindingFlags: {IGNORE_AUTOREPEAT: 16},
                get is_wayland_compositor() {
                    return globalThis.gmTest.noCompositorQuery ? undefined : () => globalThis.gmTest.wayland;
                }};\n`,
        'resource:///org/gnome/shell/extensions/extension.js': `
export class Extension {
    constructor() { this.uuid = 'test@uuid'; this.dir = {get_child: () => null}; }
    getSettings() { return globalThis.gmTest.settings; }
}
`,
        'resource:///org/gnome/shell/ui/main.js':
            'export const overview = globalThis.gmTest.overview;\nexport const panel = globalThis.gmTest.panel;\n' +
            'export const screenShield = globalThis.gmTest.screenShield;\nexport const sessionMode = globalThis.gmTest.sessionMode;\n' +
            'export const actionMode = 1;\n' +
            'export const wm = {\n' +
            '    addKeybinding: (name, settings, flags, modes, handler) => { globalThis.gmTest.keybindings.set(name, handler); globalThis.gmTest.event(`wm.add ${name}`); },\n' +
            '    removeKeybinding: name => { globalThis.gmTest.keybindings.delete(name); globalThis.gmTest.event(`wm.remove ${name}`); },\n' +
            '};\n',
    },
    locals: {
        'extension.js': extensionSource,
        'appearance.js': APPEARANCE_STUB,
        'daemon.js': DAEMON_STUB,
        'fallbackMenu.js': FALLBACK_STUB,
        'menuBarButton.js': MENU_BAR_BUTTON_STUB,
        'nativeMenu.js': NATIVE_STUB,
        'panelBar.js': 'export function addBarButton() {}',
        'shortcutMenu.js': SHORTCUT_STUB,
        'shortcutStore.js': STORE_STUB,
        'windowActions.js': WINDOW_ACTIONS_STUB,
        'menuSearch.js': SEARCH_STUB,
    },
};
const {default: GlobalMenuExtension} = await importWithStubs('extension.js', extensionStubs);

const {default: ExtensionWithSearch} = await importWithStubs('extension.js', {
    locals: {
        ...extensionStubs.locals,
        'appearance.js': APPEARANCE_STUB + '\nexport function onSearchOpened() {}\nexport function onSearchClosed() {}',
        // each enable gets an empty cache so saved search usage never leaks between sessions
        'menuSearch.js': readSource('menuSearch.js').replace(/'gi:\/\/(Clutter|Shell|St)'/g, "'resource:///gm-test/$1.js'")
            .replace('GLib.get_user_cache_dir()', "GLib.dir_make_tmp('gm-cache-XXXXXX')"),
    },
    resources: {
        ...extensionStubs.resources,
        'resource:///gm-test/Shell.js': extensionStubs.resources['resource:///gm-test/Shell.js'].replace('NORMAL: 1', 'NORMAL: 1, SYSTEM_MODAL: 2'),
        'resource:///gm-test/St.js': `
const themeContext = Object.assign(new globalThis.gmTest.Emitter(), {scale_factor: 1});
class Widget extends globalThis.gmTest.Emitter {
    constructor(properties) {
        super();
        Object.assign(this, properties);
        this.children = [];
        this.clutter_text = this;
        this.vadjustment = {remove_transition() {}};
    }
    add_constraint() {}
    add_child(child) { this.children.push(child); }
    destroy() { globalThis.gmTest.event('search.actorDestroyed'); }
    destroy_all_children() { this.children = []; }
    get_text() { return this.text ?? ''; }
    set_text(text) { this.text = text; this.emit('text-changed'); }
    set_markup() {}
    set_style() {}
    set(properties) { Object.assign(this, properties); }
    has_allocation() { return false; }
    add_style_pseudo_class() {}
    remove_style_pseudo_class() {}
    remove_all_transitions() {}
    grab_key_focus() {}
}
export default {
    Widget, BoxLayout: Widget, Entry: Widget, ScrollView: Widget, Label: Widget, Icon: Widget, Button: Widget,
    ThemeContext: {get_for_stage: () => themeContext},
    Settings: {get: () => ({enable_animations: false})},
    PolicyType: {NEVER: 1, AUTOMATIC: 2},
};
`,
        'resource:///gm-test/Clutter.js': `export default {
    BindConstraint: class {}, BindCoordinate: {ALL: 0}, BinLayout: class {},
    ActorAlign: {CENTER: 1, START: 2}, Orientation: {VERTICAL: 1}, GrabState: {ALL: 3},
};`,
        'resource:///org/gnome/shell/misc/animationUtils.js': 'export function ensureActorVisibleInScrollView() {}',
        'resource:///org/gnome/shell/ui/main.js': extensionStubs.resources['resource:///org/gnome/shell/ui/main.js']
            .replace('export const actionMode', 'export let actionMode') + `
const state = globalThis.gmTest;
export const layoutManager = Object.assign(new state.Emitter(), {
    focusMonitor: {x: 0, y: 0, width: 800, height: 600},
    get primaryMonitor() { return {index: 0, ...this.focusMonitor}; },
    getWorkAreaForMonitor() { return this.focusMonitor; },
    modalDialogGroup: {add_child(actor) { state.searchActor = actor; }},
});
export function pushModal() {
    state.event('search.push');
    state.stage.is_grabbed = true;
    state.stage.emit('notify::is-grabbed');
    if (!state.wayland)
        state.focus(null);
    actionMode = 2;
    return {get_seat_state: () => 3, is_revoked: () => false};
}
export function popModal() {
    state.event('search.pop');
    state.stage.is_grabbed = false;
    state.stage.emit('notify::is-grabbed');
    actionMode = 1;
}
`,
    },
});

// Every log line the process writes. A writer can be set once per process.
const logged = [];
const fieldText = v => {
    const value = v instanceof GLib.Variant ? v.deepUnpack() : v;
    return typeof value === 'string' ? value : new TextDecoder().decode(value);
};
GLib.log_set_writer_func((level, fields) => {
    logged.push(fieldText(fields.MESSAGE));
    return GLib.LogWriterOutput.HANDLED;
});

/** The daemon's bus side: records calls, can answer with a D-Bus error. */
class FakeDaemon {
    constructor() {
        this.calls = [];
        this.errorName = null;
        this._object = null;
        this._ownId = 0;
    }

    start() {
        this._object = Gio.DBusExportedObject.wrapJSObject(DAEMON_XML, this);
        this._object.export(Gio.DBus.session, BUS_PATH);
        this._ownId = Gio.bus_own_name_on_connection(Gio.DBus.session, BUS_NAME,
            Gio.BusNameOwnerFlags.NONE, null, null);
        return this;
    }

    stop() {
        if (this._ownId)
            Gio.bus_unown_name(this._ownId);
        this._ownId = 0;
        this._object?.unexport();
        this._object = null;
    }

    // Without `request`, what a daemon from before request ids sends
    sendTree(tree, request) {
        if (request !== undefined)
            this._object.emit_signal('MenuTreeRequest', new GLib.Variant('(s)', [request]));
        this._object.emit_signal('SendMenuTree', new GLib.Variant('(s)', [JSON.stringify(tree)]));
    }

    count(method) {
        return this.calls.filter(([m]) => m === method).length;
    }

    lastWindowData() {
        return this.calls.filter(([m]) => m === 'WindowSwitched').at(-1)?.[1];
    }

    _answer(method, args, invocation) {
        this.calls.push([method, ...args]);
        if (this.errorName)
            invocation.return_dbus_error(this.errorName, 'test error');
        else
            invocation.return_value(null);
    }

    WindowSwitchedAsync(args, invocation) {
        this._answer('WindowSwitched', args, invocation);
    }

    ActivateMenuItemAsync(args, invocation) {
        this._answer('ActivateMenuItem', args, invocation);
    }

    ActivateSearchItemAsync(args, invocation) {
        this._answer('ActivateSearchItem', args, invocation);
    }

    RequestMenuTreeAsync(args, invocation) {
        this._answer('RequestMenuTree', args, invocation);
    }

    ListWindowActionsAsync(args, invocation) {
        this._answer('ListWindowActions', args, invocation);
    }
}

function wait(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

async function until(cond, what, ms = 3000) {
    const end = GLib.get_monotonic_time() + ms * 1000;
    while (!cond()) {
        if (GLib.get_monotonic_time() > end)
            throw new Error(`timed out waiting for ${what}`);
        // eslint-disable-next-line no-await-in-loop
        await wait(10);
    }
}

function makeApp(id) {
    const app = {
        windows: [],
        get_id: () => `${id}.desktop`,
        get_name: () => id,
        can_open_new_window: () => false,
        get_windows: () => app.windows,
    };
    return app;
}

/**
 * A MetaWindow double. `menubar` gives it the gtk_* properties a GTK app sets
 * on a window that exports a menubar; `xid` makes it an X11 window; `pid` is
 * the owner process mutter reports, 0 when it does not know it.
 */
function makeWindow(app, {title = 'Main', transientFor = null, attached = false, xid = null, menubar = false, pid = 4242} = {}) {
    const win = Object.assign(new Emitter(), {
        app,
        get_monitor: () => 0,
        get_transient_for: () => transientFor,
        is_attached_dialog: () => attached,
        get_client_type: () => (xid ? CLIENT_X11 : CLIENT_WAYLAND),
        // What mutter's window.c writes for each kind
        get_description: () => (xid ? `${xid} (${title})` : `W7 (${title})`),
        get_wm_class: () => app.get_id(),
        get_wm_class_instance: () => null,
        get_pid: () => pid,
    });
    if (menubar) {
        win.gtk_unique_bus_name = `:1.${app.get_id().length}`;
        win.gtk_menubar_object_path = `/org/example/${title}/menubar`;
    }
    app.windows.push(win);
    return win;
}

/** What the shell does on a focus change: MRU order, focus app, the signal. */
function focus(win) {
    t.display.focus_window = win;
    t.tracker.focus_app = win?.app ?? null;
    if (win)
        win.app.windows = [win, ...win.app.windows.filter(w => w !== win)];
    t.display.emit('notify::focus-window');
}

/** A focused GTK main window, set before the extension is enabled. */
function focusedMainWindow() {
    const app = makeApp('org.example.Editor');
    const main = makeWindow(app, {title: 'Main', menubar: true});
    t.display.focus_window = main;
    t.tracker.focus_app = app;
    return {app, main};
}

function reset() {
    for (const emitter of [t.display, t.stage, t.overview, t.panel, t.sessionMode, t.screenShield, t.settings])
        emitter._handlers.clear();
    t.display.focus_window = null;
    t.stage.is_grabbed = false;
    t.sessionMode.isLocked = false;
    t.screenShield.locked = false;
    t.tracker.focus_app = null;
    t.settings.values['enable-fallback-menu'] = true;
    t.settings.values['hide-app-name'] = false;
    t.appButton = null;
    t.fallbackWindow = null;
    t.menuOpen = false;
    t.menuOpenedHandler = null;
    t.wayland = false;
    t.noCompositorQuery = false;
    t.mapping = null;
    t.loads = [];
    t.nativeProxy = null;
    t.events = [];
    t.inputsAtDestroy = [];
    t.keybindings.clear();
    t.searchMenus = null;
    t.searchGuard = null;
    t.searchOptions = null;
    t.searchActor = null;
    logged.length = 0;
}

/**
 * Enable, run `body`, then disable and stop the daemon, whatever happened.
 *
 * @param {Function} body - receives the extension and the daemon
 * @param {object} options
 * @param {boolean} options.daemonFirst - the daemon owns its name before enable
 */
async function session(body, {daemonFirst = true, ExtensionClass = GlobalMenuExtension} = {}) {
    const daemon = new FakeDaemon();
    if (daemonFirst)
        daemon.start();
    const ext = new ExtensionClass();
    let enabled = false;
    try {
        ext.enable();
        enabled = true;
        await body(ext, daemon);
    } finally {
        if (enabled)
            ext.disable();
        daemon.stop();
        // Let the name release reach every proxy before the next test
        await wait(50);
    }
}

const trees = () => t.events.filter(e => e.startsWith('native.setItems'));

/** Focus `win` and wait for the WindowSwitched that reports it. */
async function focusAndReport(daemon, win) {
    const n = daemon.count('WindowSwitched');
    focus(win);
    await until(() => daemon.count('WindowSwitched') > n, 'WindowSwitched');
}

/** Wait for the proxy to come up, then report `win` through a focus change. */
async function connected(daemon, win) {
    await wait(150);
    await focusAndReport(daemon, win);
}
const TREE = [{label: 'File', key: 'File', children: []}];

function toggleFallback(enabled) {
    t.settings.values['enable-fallback-menu'] = enabled;
    t.settings.emit('changed::enable-fallback-menu');
}

test('a blank mapping shows nothing and ignores a tree from the daemon', async () => {
    reset();
    focusedMainWindow();
    t.mapping = {app: 'launcher', identifiers: ['org.example.editor'], menus: [], blank: true};
    await session(async (ext, daemon) => {
        await wait(150);
        focus(t.display.focus_window);
        assert.ok(t.events.includes('fallback.blank'), 'fallback hidden');
        assert.equal(t.appButton.visible, false);
        toggleFallback(false);
        const before = t.events.length;
        toggleFallback(true);
        assert.ok(t.events.slice(before).includes('fallback.blank'), 'new fallback is blank');
        assert.equal(t.appButton.visible, false);
        daemon.sendTree(TREE);
        await wait(150);
        assert.deepEqual(trees(), [], 'no native menu');
        assert.equal(daemon.count('WindowSwitched'), 0, 'the daemon is not asked');
    });
});

test('a blank mapping switched off in the preferences no longer hides the app', async () => {
    reset();
    focusedMainWindow();
    t.mapping = {app: 'launcher', identifiers: ['org.example.editor'], menus: [], blank: true};
    t.settings.values['shortcut-disabled-apps'] = ['launcher'];
    try {
        await session(async (ext, daemon) => {
            await connected(daemon, t.display.focus_window);
            assert.ok(!t.events.includes('fallback.blank'), 'the app is not blanked');
            assert.ok(daemon.count('WindowSwitched') > 0, 'the daemon is asked');
        });
    } finally {
        t.settings.values['shortcut-disabled-apps'] = [];
    }
});

test('a tree with only the GTK app menu leaves the shortcut mapping in place', async () => {
    reset();
    focusedMainWindow();
    t.mapping = {app: 'editor', identifiers: ['org.example.editor'], menus: [{label: 'File', items: []}]};
    await session(async (ext, daemon) => {
        await connected(daemon, t.display.focus_window);
        daemon.sendTree([{label: 'Editor', appMenu: true, children: []}], daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the tree');
        assert.equal(t.events.filter(e => e.startsWith('shortcuts.setMapping')).at(-1),
            'shortcuts.setMapping editor');
    });
});

test('a shortcut mapping clears native bar buttons before it adds its own', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the native tree');
        t.mapping = {app: 'viewer', menus: [{label: 'File', items: []}]};
        const before = t.events.length;
        focus(makeWindow(makeApp('org.example.Viewer')));
        const after = t.events.slice(before);
        const cleared = after.indexOf('native.clear');
        const mapped = after.indexOf('shortcuts.setMapping viewer');
        assert.ok(cleared !== -1 && mapped !== -1 && cleared < mapped, JSON.stringify(after));
    });
});

test('the native bar keeps the same app-name button when fallback is toggled', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    t.settings.values['enable-fallback-menu'] = false;
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        const button = t.appButton;
        assert.equal(button.label, app.get_name());
        assert.equal(button.visible, false, 'waiting for a menu source');
        toggleFallback(true);
        assert.equal(button.visible, true);
        toggleFallback(false);
        assert.equal(button.visible, false, 'still waiting for the same tree');
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the tree');
        assert.equal(button.visible, true);
        toggleFallback(true);
        assert.equal(t.events.at(-1), 'fallback.present true');
        toggleFallback(false);
        assert.equal(button.visible, true);
        assert.equal(t.appButton, button);
        assert.ok(!t.events.includes('appName.destroy'));
    });
});

test('an explicit GTK app menu is reachable with fallback off and no other bar buttons', async () => {
    reset();
    const {main} = focusedMainWindow();
    t.settings.values['enable-fallback-menu'] = false;
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree([{label: 'Editor', appMenu: true, children: [{label: 'About'}]}],
            daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the app menu');
        assert.equal(t.appButton.visible, true);
        assert.equal(t.appButton.items()[0].label, 'About');
        daemon.sendTree([], daemon.lastWindowData().request);
        await until(() => trees().length === 2, 'the empty tree');
        assert.equal(t.appButton.visible, false);
    });
});

test('a shortcut menu keeps the name with fallback off until focus leaves the app', async () => {
    reset();
    focusedMainWindow();
    t.mapping = {app: 'editor', menus: [{label: 'File', items: []}]};
    t.settings.values['enable-fallback-menu'] = false;
    await session(() => {
        assert.equal(t.appButton.visible, true);
        t.mapping = null;
        focus(makeWindow(makeApp('org.example.Viewer')));
        assert.equal(t.appButton.visible, false);
        focus(null);
        assert.equal(t.appButton.visible, false, 'desktop without fallback');
        toggleFallback(true);
        assert.equal(t.appButton.visible, true);
        assert.equal(t.appButton.label, 'Desktop');
    }, {daemonFirst: false});
});

test('the fallback skips the wait when no daemon can send a menu', async () => {
    reset();
    const app = makeApp('org.example.Viewer');
    t.display.focus_window = makeWindow(app);
    t.tracker.focus_app = app;
    await session(() => {
        assert.equal(t.events.filter(e => e.startsWith('fallback.present')).at(-1),
            'fallback.present false immediate');
    }, {daemonFirst: false});
});

test('the fallback keeps the wait for a wayland window while a daemon runs', async () => {
    reset();
    const app = makeApp('org.example.Viewer');
    const win = makeWindow(app);
    t.display.focus_window = win;
    t.tracker.focus_app = app;
    await session(async (_ext, daemon) => {
        await connected(daemon, win);
        assert.equal(t.events.filter(e => e.startsWith('fallback.present')).at(-1),
            'fallback.present false');
    });
});

test('the fallback keeps the wait for an x11 window', async () => {
    reset();
    const app = makeApp('org.example.Viewer');
    const win = makeWindow(app, {xid: '0x2a00007'});
    t.display.focus_window = win;
    t.tracker.focus_app = app;
    await session(async (_ext, daemon) => {
        await connected(daemon, win);
        assert.equal(t.events.filter(e => e.startsWith('fallback.present')).at(-1),
            'fallback.present false');
    });
});

test('the fallback keeps the wait for a gtk menubar window', async () => {
    reset();
    const app = makeApp('org.example.Editor');
    const win = makeWindow(app, {menubar: true});
    t.display.focus_window = win;
    t.tracker.focus_app = app;
    await session(async (_ext, daemon) => {
        await connected(daemon, win);
        assert.equal(t.events.filter(e => e.startsWith('fallback.present')).at(-1),
            'fallback.present false');
    });
});

test('the fallback skips the wait for a menubar when no daemon is running', async () => {
    reset();
    const app = makeApp('org.example.Editor');
    t.display.focus_window = makeWindow(app, {menubar: true});
    t.tracker.focus_app = app;
    await session(() => {
        assert.equal(t.events.filter(e => e.startsWith('fallback.present')).at(-1),
            'fallback.present false immediate');
    }, {daemonFirst: false});
});

test('a same-app window switch closes the name popup and expires its old app actions', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    const other = makeWindow(app);
    let quits = 0;
    app.request_quit = () => quits++;
    await session(() => {
        const button = t.appButton;
        button.menu.isOpen = true;
        const oldQuit = button.items().at(-1).onActivate;
        focus(other);
        assert.equal(button.menu.isOpen, false);
        focus(main);
        oldQuit();
        assert.equal(quits, 0);
        button.items().at(-1).onActivate();
        assert.equal(quits, 1);
    }, {daemonFirst: false});
});

test('a fold-only mapping suppresses fallback on focus, re-enable and empty daemon updates', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    t.mapping = {app: 'editor', menus: [{label: app.get_name(), items: [{label: 'Relaunch'}]}]};
    await session(async (_ext, daemon) => {
        assert.equal(t.events.find(event => event.startsWith('fallback.present ')), 'fallback.present true');
        toggleFallback(false);
        assert.equal(t.appButton.visible, true);
        assert.equal(t.appButton.items()[0].label, 'Relaunch');
        toggleFallback(true);
        assert.equal(t.events.at(-1), 'fallback.present true');
        await connected(daemon, main);
        daemon.sendTree([], daemon.lastWindowData().request);
        await until(() => trees().length === 1, 'the empty tree');
        assert.equal(t.events.at(-1), 'fallback.present true');
    });
});

test('a fold-only native tree suppresses fallback and still takes priority over a mapping', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    t.mapping = {app: 'editor', menus: [{label: 'File', items: [{label: 'Save'}]}]};
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        const label = app.get_name();
        daemon.sendTree([{label, children: [{label: 'Relaunch'}]}], daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the native tree');
        assert.equal(t.events.at(-1), 'fallback.present true');
        assert.equal(t.events.filter(e => e.startsWith('shortcuts.setMapping')).at(-1),
            'shortcuts.setMapping null');
        assert.equal(t.appButton.items()[0].label, 'Relaunch');
        toggleFallback(false);
        assert.equal(t.appButton.visible, true);
        toggleFallback(true);
        assert.equal(t.events.at(-1), 'fallback.present true');
        focus(makeWindow(app));
        assert.equal(t.events.at(-1), 'fallback.present true', 'cached native tree');
        t.settings.values['hide-app-name'] = true;
        t.appButton.menu.isOpen = true;
        t.settings.emit('changed::hide-app-name');
        assert.equal(t.appButton.menu.isOpen, false);
        assert.ok(!t.appButton.items().some(item => item.label === 'Relaunch'));
        assert.equal(t.events.at(-1), 'fallback.present true');
    });
});

function openOwnPopup() {
    t.menuOpen = true;
    t.appButton.menu.isOpen = true;
    t.menuOpenedHandler?.();
    t.stage.is_grabbed = true;
    t.stage.emit('notify::is-grabbed');
    focus(null);
}

function releaseGrab() {
    t.menuOpen = false;
    t.appButton.menu.isOpen = false;
    t.stage.is_grabbed = false;
    t.stage.emit('notify::is-grabbed');
}

test('a null focus under an own popup grab keeps the bar, its menus and the open popup', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the tree');
        const before = t.events.length;
        openOwnPopup();
        const during = t.events.slice(before);
        assert.ok(!during.includes('native.clear'), 'native menus kept');
        assert.ok(!during.includes('fallback.closeAll'), 'fallback popups kept');
        assert.ok(!during.some(e => e.startsWith('fallback.present')), 'bar not rebuilt');
        assert.equal(t.appButton.menu.isOpen, true, 'popup stays open');
        assert.equal(t.appButton.label, app.get_name());
        releaseGrab();
        focus(main);
        await wait(300);
        assert.ok(!t.events.slice(before).includes('native.clear'), 'focus coming back clears nothing');
        assert.equal(t.appButton.label, app.get_name());
    });
});

test('a tree received under an X11 popup grab stays folded into the app name', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        openOwnPopup();
        daemon.sendTree([{label: app.get_name(), children: [{label: 'About'}]}], daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the tree while grabbed');
        assert.equal(t.appButton.items()[0].label, 'About');
        releaseGrab();
        focus(main);
    });
});

test('after the grab ends with focus still away the bar follows the real focus', async () => {
    reset();
    focusedMainWindow();
    await session(async () => {
        openOwnPopup();
        assert.ok(t.appButton.label !== 'Desktop', 'held while grabbed');
        releaseGrab();
        await until(() => t.appButton.label === 'Desktop', 'the desktop label', 1000);
    }, {daemonFirst: false});
});

test('a new popup cancels the earlier settle and gets its own settle on close', async () => {
    reset();
    focusedMainWindow();
    const other = makeWindow(makeApp('org.example.Viewer'));
    await session(async ext => {
        openOwnPopup();
        releaseGrab();
        assert.ok(ext._menubar._settleId);
        focus(other);
        openOwnPopup();
        await wait(250);
        assert.equal(t.appButton.label, other.app.get_name());
        assert.equal(t.appButton.menu.isOpen, true);
        releaseGrab();
        await until(() => t.appButton.label === 'Desktop', 'the second settle');
    }, {daemonFirst: false});
});

test('reopening before X11 restores focus cancels the pending settle immediately', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(ext => {
        openOwnPopup();
        releaseGrab();
        assert.ok(ext._menubar._settleId);
        openOwnPopup();
        assert.equal(ext._menubar._settleId, 0);
        assert.equal(t.fallbackWindow, main);
    }, {daemonFirst: false});
    assert.equal(t.fallbackWindow, null);
});

test('on Wayland an empty workspace clears the bar even with a popup grabbed', async () => {
    reset();
    t.wayland = true;
    focusedMainWindow();
    await session(() => {
        openOwnPopup();
        assert.equal(t.appButton.label, 'Desktop');
        assert.equal(t.appButton.menu.isOpen, false);
    }, {daemonFirst: false});
});

test('a null focus with no own popup open still clears the bar at once', async () => {
    reset();
    focusedMainWindow();
    await session(() => {
        t.stage.is_grabbed = true;
        focus(null);
        assert.equal(t.appButton.label, 'Desktop');
    }, {daemonFirst: false});
});

test('unmanaging the menu window closes every popup even while focus is held', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(() => {
        openOwnPopup();
        const before = t.events.length;
        main.emit('unmanaging');
        assert.equal(t.appButton.menu.isOpen, false, 'name popup closed');
        assert.ok(t.events.slice(before).includes('fallback.closeAll'), 'fallback popups closed');
        assert.equal(t.appButton.label, 'Desktop', 'the bar follows the real focus');
    }, {daemonFirst: false});
});

test('unmanaging the native menu source closes the popup while the focused transient survives', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    const chooser = makeWindow(app, {title: 'Open', transientFor: main, menubar: true});
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        await focusAndReport(daemon, chooser);
        assert.equal(daemon.lastWindowData().gtk_menubar_object_path, '/org/example/Main/menubar');
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the parent tree');
        t.appButton.menu.isOpen = true;
        const before = t.events.length;
        const calls = daemon.count('WindowSwitched');
        main.emit('unmanaging');
        assert.equal(t.appButton.menu.isOpen, false);
        assert.ok(t.events.slice(before).includes('native.clear'));
        assert.equal(main.handlerCount, 0);
        assert.equal(chooser.handlerCount, 1);
        await until(() => daemon.count('WindowSwitched') > calls, 'the transient request');
        assert.equal(daemon.lastWindowData().gtk_menubar_object_path, '/org/example/Open/menubar');
    });
});

test('a real focus change closes the fallback popups', async () => {
    reset();
    focusedMainWindow();
    await session(() => {
        const before = t.events.length;
        focus(makeWindow(makeApp('org.example.Viewer')));
        assert.ok(t.events.slice(before).includes('fallback.closeAll'));
    }, {daemonFirst: false});
});

test('owner loss closes a name popup showing folded native items on Wayland', async () => {
    reset();
    t.wayland = true;
    const {main} = focusedMainWindow();
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree([{appMenu: true, children: [{label: 'Native Prefs'}]}], daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the folded tree');
        assert.ok(t.appButton.items().some(item => item.label === 'Native Prefs'));
        t.appButton.menu.isOpen = true;
        const before = t.events.length;
        daemon.stop();
        await until(() => t.events.slice(before).includes('native.clear'), 'the shown tree dropped');
        assert.equal(t.appButton.menu.isOpen, false);
        assert.equal(t.display.focus_window, main);
        assert.ok(!t.appButton.items().some(item => item.label === 'Native Prefs'));
    });
});

test('native menus from a daemon that lost its name are dropped and not restored from the cache', async () => {
    reset();
    const {main} = focusedMainWindow();
    const other = makeWindow(makeApp('org.example.Viewer'));
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the tree');
        const before = t.events.length;
        daemon.stop();
        await until(() => t.events.slice(before).includes('native.clear'), 'the shown tree dropped');
        assert.equal(t.events.filter(e => e.startsWith('fallback.present')).at(-1), 'fallback.present false immediate');
        focus(other);
        const back = t.events.length;
        focus(main);
        const after = t.events.slice(back);
        assert.ok(!after.some(e => e.startsWith('native.setItems')), 'no cached tree');
        assert.equal(after.filter(e => e.startsWith('fallback.present')).at(-1), 'fallback.present false immediate');
    });
});

// The mapping files are read without blocking the shell

test('enable() reads the mappings asynchronously and refreshes when they are in', async () => {
    reset();
    focusedMainWindow();
    await session(async () => {
        assert.deepEqual(t.events.filter(e => e.startsWith('store.')), ['store.loadAsync', 'store.resolve']);
        t.loads[0].resolve();
        await wait(20);
        assert.equal(t.events.filter(e => e === 'store.resolve').length, 2, 'the menu bar refreshed');
        assert.ok(!t.events.includes('store.load'), 'no synchronous load');
    }, {daemonFirst: false});
});

test('a mappings revision change reloads asynchronously and a newer reload cancels the older', async () => {
    reset();
    focusedMainWindow();
    await session(async () => {
        t.loads[0].resolve();
        await wait(20);
        t.settings.emit('changed::shortcuts-revision');
        t.settings.emit('changed::shortcuts-revision');
        assert.equal(t.loads.length, 3);
        assert.ok(t.loads[1].cancellable.is_cancelled(), 'the first reload is superseded');
        assert.ok(!t.loads[2].cancellable.is_cancelled());
        const resolves = t.events.filter(e => e === 'store.resolve').length;
        t.loads[2].resolve();
        await wait(20);
        assert.equal(t.events.filter(e => e === 'store.resolve').length, resolves + 1);
        assert.ok(!t.events.includes('store.load'), 'no synchronous load');
        assert.deepEqual(logged, []);
    }, {daemonFirst: false});
});

test('a load that finishes after disable() is cancelled and does nothing', async () => {
    reset();
    focusedMainWindow();
    const ext = new GlobalMenuExtension();
    ext.enable();
    const {cancellable} = t.loads[0];
    assert.ok(!cancellable.is_cancelled());
    ext.disable();
    assert.ok(cancellable.is_cancelled(), 'disable() cancels the load');
    const resolves = t.events.filter(e => e === 'store.resolve').length;
    await wait(50);
    t.loads[0].resolve();
    await wait(50);
    assert.equal(t.events.filter(e => e === 'store.resolve').length, resolves, 'no refresh');
    assert.deepEqual(logged, [], 'a cancelled load is not an error');
});

// R1-43: the proxy's lifecycle, kept the same through the rewrite

test('a tree the daemon sends reaches the native menu', async () => {
    reset();
    focusedMainWindow();
    await session(async (ext, daemon) => {
        await wait(100);
        daemon.sendTree(TREE);
        await until(() => trees().length > 0, 'the tree');
        assert.deepEqual(trees(), ['native.setItems File']);
    });
});

test('disabled before the proxy is ready: nothing stays connected', async () => {
    reset();
    focusedMainWindow();
    const daemon = new FakeDaemon();
    const ext = new GlobalMenuExtension();
    ext.enable();
    ext.disable();
    t.events = [];
    daemon.start();
    try {
        await wait(150);
        daemon.sendTree(TREE);
        await wait(150);
        assert.deepEqual(t.events, [], 'nothing reaches the menus');
        assert.equal(daemon.count('WindowSwitched'), 0, 'nothing sent');
        assert.equal(liveInputs() + t.settings.handlerCount, 0, 'every handler disconnected');
        assert.deepEqual(logged, [], 'log');
    } finally {
        daemon.stop();
        await wait(50);
    }
});

// R1-34: an absent or crashed daemon is reported once, by daemon.js

test('no daemon: focus changes and menu opens send nothing and log nothing', async () => {
    reset();
    const {app} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await wait(150);
        focus(makeWindow(app, {title: 'Second', menubar: true}));
        t.nativeProxy.RequestMenuTree();
        t.nativeProxy.ActivateMenuItem('File');
        await wait(200);
        assert.equal(daemon.calls.length, 0, 'calls');
        assert.deepEqual(logged, [], 'log');
    }, {daemonFirst: false});
});

// NoReply is what the bus answers when the daemon exits before replying
test('ServiceUnknown, NameHasNoOwner and NoReply answers are not logged', async () => {
    for (const errorName of ['org.freedesktop.DBus.Error.ServiceUnknown',
        'org.freedesktop.DBus.Error.NameHasNoOwner', 'org.freedesktop.DBus.Error.NoReply']) {
        reset();
        const {app} = focusedMainWindow();
        // eslint-disable-next-line no-await-in-loop
        await session(async (ext, daemon) => {
            daemon.errorName = errorName;
            await wait(150);
            focus(makeWindow(app, {title: 'Second', menubar: true}));
            t.nativeProxy.RequestMenuTree();
            t.nativeProxy.ActivateMenuItem('File');
            await until(() => daemon.count('ActivateMenuItem') > 0, 'the calls');
            await wait(100);
            assert.deepEqual(logged, [], errorName);
        });
    }
});

test('any other error is logged once, naming the method', async () => {
    reset();
    focusedMainWindow();
    await session(async (ext, daemon) => {
        await wait(150);
        daemon.errorName = 'org.freedesktop.DBus.Error.Failed';
        logged.length = 0;
        t.nativeProxy.RequestMenuTree();
        await until(() => daemon.count('RequestMenuTree') > 0, 'the call');
        await wait(100);
        assert.equal(logged.length, 1, `one line: ${JSON.stringify(logged)}`);
        assert.ok(logged[0].includes('RequestMenuTree'), `names the method: ${logged[0]}`);
    });
});

// H-17: enabling, and every unlock, starts with a window already focused

test('enable builds the menu for the focused window without a focus change', async () => {
    reset();
    focusedMainWindow();
    t.mapping = {app: 'editor'};
    await session(() => {
        assert.ok(t.events.includes('shortcuts.setMapping editor'), JSON.stringify(t.events));
    }, {daemonFirst: false});
});

test('enable reports the focused window once the daemon takes its name', async () => {
    reset();
    focusedMainWindow();
    await session(async (ext, daemon) => {
        await wait(150);
        daemon.start();
        await until(() => daemon.count('WindowSwitched') > 0, 'WindowSwitched');
        assert.equal(daemon.lastWindowData().gtk_menubar_object_path, '/org/example/Main/menubar');
    }, {daemonFirst: false});
});

test('enable reports the focused window to a daemon that already runs', async () => {
    reset();
    focusedMainWindow();
    await session(async (ext, daemon) => {
        await until(() => daemon.count('WindowSwitched') > 0, 'WindowSwitched');
        await wait(100);
        assert.equal(daemon.count('WindowSwitched'), 1, 'sent once');
    });
});

// H-16: at shell shutdown the panel goes, our buttons with it, while the
// extension stays enabled and windows are still closing

test('after the panel is destroyed, focus changes and trees reach no menu', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        t.panel.emit('destroy');
        t.events = [];
        const sent = daemon.count('WindowSwitched');
        focus(makeWindow(app, {title: 'Second', menubar: true}));
        focus(null);
        daemon.sendTree(TREE);
        await wait(150);
        assert.deepEqual(t.events, [], 'menus untouched');
        assert.equal(daemon.count('WindowSwitched'), sent, 'nothing sent');
        assert.deepEqual(logged, [], 'log');
    });
});

test('disable disconnects every input before it destroys a menu, in reverse order', async () => {
    reset();
    focusedMainWindow();
    await session(() => {});
    const lifecycle = t.events.filter(e => /\.(new|start|destroy)$/.test(e));
    const built = lifecycle.filter(e => !e.endsWith('.destroy')).map(e => e.replace(/\.(new|start)$/, ''));
    const torn = lifecycle.filter(e => e.endsWith('.destroy')).map(e => e.replace(/\.destroy$/, ''));
    assert.deepEqual(torn, built.reverse(), 'destroy order');
    const menus = ['fallback.destroy', 'appName.destroy', 'native.destroy', 'shortcuts.destroy'];
    assert.deepEqual(t.inputsAtDestroy.filter(([name, live]) => menus.includes(name) && live > 0), [],
        'inputs still connected');
    assert.equal(liveInputs() + t.settings.handlerCount, 0, 'every handler disconnected');
});

test('the focus grab handler is scoped to the bar and removed on disable', async () => {
    reset();
    focusedMainWindow();
    await session(ext => {
        assert.equal([...t.stage._handlers.values()].filter(handler => handler.owner === ext._menubar).length, 1);
        assert.equal(typeof t.menuOpenedHandler, 'function');
    }, {daemonFirst: false});
    assert.equal(t.stage.handlerCount, 0);
    assert.equal(t.menuOpenedHandler, null);
});

test('the search key is bound in enable and removed with the search in disable', async () => {
    reset();
    focusedMainWindow();
    await session(() => {
        assert.ok(t.keybindings.has('search-menus-key'), 'key bound');
        t.keybindings.get('search-menus-key')();
        assert.equal(t.events.at(-1), 'search.toggle');
    });
    assert.equal(t.keybindings.size, 0, 'key removed');
    const order = t.events.filter(e => e === 'wm.remove search-menus-key' || e === 'search.destroy' || e === 'native.destroy');
    assert.deepEqual(order, ['wm.remove search-menus-key', 'search.destroy', 'native.destroy']);
});

test('the search reads the native menus and the shortcut mapping of the focused app', async () => {
    reset();
    const {main} = focusedMainWindow();
    t.mapping = {app: 'editor', menus: [{label: 'File', items: []}]};
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree([{label: 'Help', key: 'Help', appMenu: true, children: []}],
            daemon.lastWindowData().request);
        await until(() => trees().length > 0, 'the tree');
        assert.deepEqual(t.searchMenus().map(m => m.label),
            ['org.example.Editor Help', 'mapped editor']);
    });
});

test('search waits for the current window acknowledgement even on a same-app switch', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    const second = makeWindow(app, {title: 'Second', menubar: true});
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        const request = daemon.lastWindowData().request;
        daemon.sendTree(TREE);
        await until(() => trees().length === 1, 'the legacy tree');
        assert.deepEqual(t.searchMenus(), []);
        assert.equal(t.searchOptions.isLoading(), true, 'loading until the acknowledged tree');
        assert.equal(t.searchOptions.getApp().id, app.get_id());
        daemon.sendTree(TREE, request);
        await until(() => trees().length === 2, 'the acknowledged tree');
        assert.equal(t.searchOptions.isLoading(), false);
        const asked = daemon.count('RequestMenuTree');
        t.searchOptions.requestMenus();
        await until(() => daemon.count('RequestMenuTree') > asked, 'a fresh tree for the search');
        const [result] = t.searchMenus();
        result.onActivate();
        await until(() => daemon.count('ActivateSearchItem') === 1, 'the checked activation');
        assert.deepEqual(daemon.calls.at(-1), ['ActivateSearchItem', request, 'File']);

        await focusAndReport(daemon, second);
        assert.equal(trees().at(-1), 'native.setItems File', 'the panel still has its cached tree');
        daemon.sendTree(TREE, request);
        result.onActivate();
        await wait(50);
        assert.deepEqual(t.searchMenus(), []);
        assert.equal(daemon.count('ActivateSearchItem'), 1);
    });
});

test('a changed tree refreshes search, a vanished owner closes it, both invalidate its callbacks', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        const request = daemon.lastWindowData().request;
        daemon.sendTree(TREE, request);
        await until(() => trees().length === 1, 'the acknowledged tree');
        const [old] = t.searchMenus();
        const closes = () => t.events.filter(e => e === 'search.close').length;
        const refreshes = () => t.events.filter(e => e === 'search.refresh').length;
        const before = closes();
        const refreshed = refreshes();
        daemon.sendTree(TREE, request);
        await until(() => trees().length === 2, 'the duplicate tree');
        assert.equal(closes(), before);
        assert.equal(refreshes(), refreshed);
        daemon.sendTree([{label: 'Help', key: 'Help'}], request);
        await until(() => refreshes() > refreshed, 'the search to refresh after a tree change');
        assert.equal(closes(), before);
        old.onActivate();
        const [updated] = t.searchMenus();
        const after = closes();
        daemon.stop();
        await until(() => closes() > after, 'the search to close after the daemon exits');
        updated.onActivate();
        assert.deepEqual(t.searchMenus(), []);
        assert.equal(daemon.count('ActivateSearchItem'), 0);
    });
});

test('mapping activation expires on a new grab, session change, lock, focus change or disable', async () => {
    reset();
    const {main} = focusedMainWindow();
    t.mapping = {app: 'editor', menus: [{label: 'File', items: []}]};
    let guard;
    await session(() => {
        const freshGuard = () => {
            assert.equal(t.searchMenus().length, 1);
            assert.ok(t.searchGuard(), 'ready to dispatch');
            return t.searchGuard;
        };
        guard = freshGuard();
        t.stage.is_grabbed = true;
        t.stage.emit('notify::is-grabbed');
        t.stage.is_grabbed = false;
        t.stage.emit('notify::is-grabbed');
        assert.equal(guard(), false, 'a grab that already closed still cancels dispatch');

        guard = freshGuard();
        t.sessionMode.emit('updated');
        assert.equal(t.events.at(-1), 'search.close');
        assert.equal(guard(), false, 'session mode changed');

        guard = freshGuard();
        t.screenShield.locked = true;
        t.screenShield.emit('locked-changed');
        assert.equal(t.events.at(-1), 'search.close');
        assert.deepEqual(t.searchMenus(), []);
        t.screenShield.locked = false;
        assert.equal(guard(), false, 'a lock that already cleared still cancels dispatch');

        guard = freshGuard();
        t.display.focus_window = null;
        assert.equal(guard(), false, 'focus changed before its signal arrived');
        focus(main);
        assert.equal(guard(), false, 'the original window regained focus');
        guard = freshGuard();
    }, {daemonFirst: false});
    assert.equal(guard(), false, 'extension disabled');
});

test('a confirmed search activation survives a tree refresh but expires on a session change', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(async (_ext, daemon) => {
        await connected(daemon, main);
        const request = daemon.lastWindowData().request;
        daemon.sendTree([{label: 'Save', key: 'save', action: true}], request);
        await until(() => trees().length === 1, 'the menu tree');
        const [result] = t.searchMenus(true);
        const revision = t.searchOptions.getMenuRevision();
        daemon.sendTree([{label: 'Save As', key: 'save-as', action: true}], request);
        await until(() => t.searchOptions.getMenuRevision() !== revision, 'the refreshed menu revision');

        result.onActivate(undefined, revision);
        await until(() => daemon.count('ActivateSearchItem') === 1, 'the confirmed activation');
        assert.deepEqual(daemon.calls.at(-1), ['ActivateSearchItem', request, 'save']);

        t.sessionMode.emit('updated');
        result.onActivate(undefined, revision);
        await wait(50);
        assert.equal(daemon.count('ActivateSearchItem'), 1);
    });
});

test('search survives its x11 modal grab, refreshes results and dispatches Enter after focus returns', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        const request = daemon.lastWindowData().request;
        const switches = daemon.count('WindowSwitched');
        daemon.sendTree([{label: 'Save', key: 'save', action: true}], request);
        await until(() => trees().length === 1, 'the pre-grab tree');
        t.keybindings.get('search-menus-key')();
        const popup = ext._search;
        assert.equal(t.display.focus_window, null);
        assert.equal(popup._backdrop, t.searchActor);
        assert.ok(t.stage.is_grabbed);
        popup._entry.set_text('save');
        assert.deepEqual(popup._results.map(result => result.label), ['org.example.Editor Save']);

        daemon.sendTree([{label: 'Save Copy', key: 'copy', action: true}], request);
        await until(() => popup._results[0]?.label.endsWith('Save Copy'), 'refreshed results during the grab');
        assert.equal(popup._entry.get_text(), 'save');
        popup._entry.clutter_text.emit('activate');
        assert.equal(t.stage.is_grabbed, false);
        await wait(30);
        assert.equal(daemon.count('ActivateSearchItem'), 0);
        focus(main);
        await until(() => daemon.count('ActivateSearchItem') === 1, 'activation after restoring focus');
        assert.deepEqual(daemon.calls.find(call => call[0] === 'ActivateSearchItem'), ['ActivateSearchItem', request, 'copy']);
        await wait(220);
        assert.equal(daemon.count('ActivateSearchItem'), 1);
        assert.equal(daemon.count('WindowSwitched'), switches);
        assert.equal(t.events.filter(event => event === 'search.pop').length, 1);
        t.keybindings.get('search-menus-key')();
        assert.deepEqual(popup._results.map(result => result.label), ['org.example.Editor Save Copy']);
    }, {ExtensionClass: ExtensionWithSearch});
});

test('search updates the loading state through the acknowledged tree receipt', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        const request = daemon.lastWindowData().request;
        const requests = daemon.count('RequestMenuTree');
        t.keybindings.get('search-menus-key')();
        const popup = ext._search;
        popup._entry.set_text('save');
        const hasHint = text => popup._list.children.some(child => child.text === text);
        assert.ok(hasHint('Loading menus…'));
        await until(() => daemon.count('RequestMenuTree') > requests, 'search requests the tree');
        daemon.sendTree([{label: 'Save', key: 'save', action: true}, {label: 'Recent', submenu: true}], request);
        await until(() => popup._results.length === 1, 'the partial tree supplies the first result');
        assert.equal(popup._entry.get_text(), 'save');
        assert.ok(!hasHint('Loading menus…'));
        assert.equal(popup._results[0].label, 'org.example.Editor Save');
        popup._entry.clutter_text.emit('activate');
        focus(main);
        await until(() => daemon.count('ActivateSearchItem') === 1, 'the entry from the received tree dispatches');
    }, {ExtensionClass: ExtensionWithSearch});
});

test('search drops a chosen command when x11 focus comes back after the deadline', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        const request = daemon.lastWindowData().request;
        daemon.sendTree([{label: 'Save', key: 'save', action: true}], request);
        await until(() => trees().length === 1, 'the menu tree');
        t.keybindings.get('search-menus-key')();
        const popup = ext._search;
        popup._entry.set_text('save');
        popup._entry.clutter_text.emit('activate');
        await wait(250);
        assert.equal(t.stage.is_grabbed, false);
        assert.equal(daemon.count('ActivateSearchItem'), 0);
        await focusAndReport(daemon, main);
        daemon.sendTree([{label: 'Save', key: 'save', action: true}], daemon.lastWindowData().request);
        await until(() => ext._menubar.searchMenus().length === 1, 'the restored window tree');
        t.keybindings.get('search-menus-key')();
        assert.deepEqual(popup._results, []);
        assert.equal(daemon.count('ActivateSearchItem'), 0);
    }, {ExtensionClass: ExtensionWithSearch});
});

test('search follows real focus loss on shells without a compositor query', async () => {
    reset();
    t.wayland = true;
    t.noCompositorQuery = true;
    focusedMainWindow();
    await session(ext => {
        t.keybindings.get('search-menus-key')();
        assert.ok(ext._search.isOpen);
        focus(null);
        assert.equal(ext._search.isOpen, false);
        assert.equal(t.fallbackWindow, null);
        assert.equal(t.stage.is_grabbed, false);
    }, {daemonFirst: false, ExtensionClass: ExtensionWithSearch});
});

test('search accepts a replacement tracker app object with the same id', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    t.mapping = {app: 'editor', menus: [{label: 'File', items: []}]};
    await session(() => {
        assert.equal(t.searchMenus().length, 1);
        main.app = {...app};
        assert.equal(t.searchMenus().length, 1, 'same app id');
        assert.ok(t.searchGuard(), 'ready to dispatch with the replaced app object');
        main.app = makeApp('other');
        assert.deepEqual(t.searchMenus(), []);
        main.app = app;
    }, {daemonFirst: false});
});

// R1-33: dialogs and other transient windows

test('a dialog reports the window it is transient for', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        const chooser = makeWindow(app, {title: 'Open', transientFor: main});
        const replacement = makeApp(app.get_name());
        await focusAndReport(daemon, makeWindow(replacement, {title: 'Confirm', transientFor: chooser, attached: true}));
        assert.equal(daemon.lastWindowData().gtk_menubar_object_path, '/org/example/Main/menubar');
    });
});

test('a parent window of another app is not used', async () => {
    reset();
    const {main} = focusedMainWindow();
    const portal = makeApp('org.example.Portal');
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        await focusAndReport(daemon, makeWindow(portal, {title: 'Open', transientFor: main, pid: 777}));
        const {request: _request, ...data} = daemon.lastWindowData();
        assert.deepEqual(data, {xid: '0', pid: '777', appName: 'org.example.Portal'});
    });
});

test('an empty tree is not cached in place of the app menu', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    const other = makeWindow(app, {title: 'Preferences'});
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree(TREE);
        await until(() => trees().length === 1, 'the tree');
        focus(other);
        daemon.sendTree([]);
        await until(() => trees().length === 3, 'the empty tree');
        focus(main);
        // Straight from the cache, before the daemon answers
        assert.equal(trees().at(-1), 'native.setItems File');
    });
});

test('a tree answering a superseded window switch is neither shown nor cached', async () => {
    reset();
    const {main} = focusedMainWindow();
    const viewer = makeWindow(makeApp('org.example.Viewer'), {title: 'Photo'});
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        const editorRequest = daemon.lastWindowData().request;
        await focusAndReport(daemon, viewer);
        const viewerRequest = daemon.lastWindowData().request;

        daemon.sendTree(TREE, editorRequest);
        daemon.sendTree([], viewerRequest);
        await until(() => trees().at(-1) === 'native.setItems ', 'the viewer tree');
        assert.ok(!trees().includes('native.setItems File'), 'the editor tree is not shown');

        await focusAndReport(daemon, main);
        const before = trees().length;
        await focusAndReport(daemon, viewer);
        assert.ok(!trees().slice(before).includes('native.setItems File'),
            'the editor tree is not cached for the viewer');
    });
});

test('a tree answering the latest window switch is shown and cached for its app', async () => {
    reset();
    const {main} = focusedMainWindow();
    const viewer = makeWindow(makeApp('org.example.Viewer'), {title: 'Photo'});
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().at(-1) === 'native.setItems File', 'the editor tree');
        await focusAndReport(daemon, viewer);
        focus(main);
        // Straight from the cache, before the daemon answers
        assert.equal(trees().at(-1), 'native.setItems File');
    });
});

// R2-CACHE: trees are cached per window

const EDIT_TREE = [{label: 'Edit', key: 'Edit', children: []}];

test('each window of an app gets its own cached tree, never another window\'s', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    const second = makeWindow(app, {title: 'Second', menubar: true});
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().at(-1) === 'native.setItems File', 'the first tree');
        await focusAndReport(daemon, second);
        daemon.sendTree(EDIT_TREE, daemon.lastWindowData().request);
        await until(() => trees().at(-1) === 'native.setItems Edit', 'the second tree');
        focus(main);
        assert.equal(trees().at(-1), 'native.setItems File', 'the first window from its own cache');
        focus(second);
        assert.equal(trees().at(-1), 'native.setItems Edit', 'the second window from its own cache');
    });
});

test('a window with no tree yet shows its app\'s last tree until its own arrives', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    const fresh = makeWindow(app, {title: 'Fresh', menubar: true});
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().at(-1) === 'native.setItems File', 'the first tree');
        await focusAndReport(daemon, fresh);
        assert.equal(trees().at(-1), 'native.setItems File', 'the app tree while pending');
        daemon.sendTree(EDIT_TREE, daemon.lastWindowData().request);
        await until(() => trees().at(-1) === 'native.setItems Edit', 'its own tree replaces it');
    });
});

test('a window that closes while unfocused drops its cached tree', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    const viewer = makeWindow(makeApp('org.example.Viewer'), {title: 'Photo'});
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        daemon.sendTree(TREE, daemon.lastWindowData().request);
        await until(() => trees().at(-1) === 'native.setItems File', 'the tree');
        await focusAndReport(daemon, viewer);
        main.emit('unmanaging');
        assert.equal(main.handlerCount, 0, 'nothing holds the closed window');
        const before = trees().length;
        await focusAndReport(daemon, makeWindow(app, {title: 'New', menubar: true}));
        assert.ok(!trees().slice(before).includes('native.setItems File'), 'the closed window tree is gone');
    });
});

test('with no window focused, a tree for the last window is not shown', async () => {
    reset();
    const {main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        const request = daemon.lastWindowData().request;
        focus(null);
        const before = trees().length;
        daemon.sendTree(TREE, request);
        await wait(150);
        assert.deepEqual(trees().slice(before), [], 'nothing is drawn');
    });
});

// R1-45: the X11 window id

test('a Wayland window with a hex number in its title is sent with xid 0', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        await focusAndReport(daemon, makeWindow(app, {title: '0x1f40.bin - GHex'}));
        assert.equal(daemon.lastWindowData().xid, '0');
    });
});

test('an X11 window sends the id from the start of its description', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        await focusAndReport(daemon, makeWindow(app, {title: 'Notes 0x10', xid: '0x1e00003'}));
        assert.equal(daemon.lastWindowData().xid, String(0x1e00003));
    });
});

// a native Wayland window has no xid so the daemon finds its menu by process

test('a window is sent with the pid of its owner process', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        await focusAndReport(daemon, makeWindow(app, {title: 'Editor', pid: 31337}));
        assert.equal(daemon.lastWindowData().pid, '31337');
    });
});

test('a window whose process mutter does not know is sent without a pid', async () => {
    reset();
    const {app, main} = focusedMainWindow();
    await session(async (ext, daemon) => {
        await connected(daemon, main);
        await focusAndReport(daemon, makeWindow(app, {title: 'Editor', pid: 0}));
        assert.equal(daemon.lastWindowData().pid, undefined);
    });
});

await run();
