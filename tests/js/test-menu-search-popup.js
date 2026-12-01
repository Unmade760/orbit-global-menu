import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {EXT_DIR, importWithStubs} from './lib/stubbed.js';

// keep the default usage file out of the real cache
const CACHE = GLib.dir_make_tmp('gm-cache-XXXXXX');

class Signals {
    handlers = new Map();

    connectObject(signal, handler, owner) { this.handlers.set(signal, {handler, owner}); }
    disconnectObject(owner) {
        for (const [signal, connection] of this.handlers) {
            if (connection.owner === owner)
                this.handlers.delete(signal);
        }
    }
    emit(signal) { this.handlers.get(signal)?.handler(this); }
}

const state = globalThis.gmSearchPopup = {
    Signals,
    monitor: {index: 0, x: 100, y: 210, width: 480, height: 320},
    stage: {is_grabbed: false},
    events: [],
    eases: [],
    seatState: 0,
    monitorOwners: new Set(),
    extensionHandlers: [],
    themeContext: new Signals(),
};
Object.defineProperty(state.themeContext, 'scale_factor', {get: () => state.scale ?? 1});
globalThis.global = {
    stage: state.stage,
    display: Object.assign(new Signals(), {
        focus_window: {get_monitor: () => 0},
        get_keybinding_action: (code, mods) => code === 65 && mods === 64 ? 42 : 0,
    }),
    get_pointer: () => [0, 0, 0],
};

const decoder = new TextDecoder();
const readSource = name => decoder.decode(GLib.file_get_contents(`${EXT_DIR}/${name}`)[1]);
const stubGi = name => readSource(name).replace(/'gi:\/\/(Clutter|Shell|St)'/g, "'resource:///gm-test/$1.js'");

const KEYS = {
    KEY_Escape: 1, KEY_Up: 2, KEY_Down: 3, KEY_Page_Up: 4, KEY_Page_Down: 5,
    KEY_Home: 6, KEY_End: 7, KEY_Return: 8, KEY_KP_Enter: 9, KEY_ISO_Enter: 10, KEY_a: 11,
};

const {MenuSearch, createManager} = await importWithStubs('menuSearch.js', {
    locals: {
        'menuSearch.js': `${stubGi('menuSearch.js').replace('GLib.get_user_cache_dir()', JSON.stringify(CACHE))}
export {createManager} from './appearance.js';`,
        'appearance.js': stubGi('appearance.js'),
    },
    resources: {
        'resource:///gm-test/Clutter.js': `
export default {
    BindConstraint: class {}, BindCoordinate: {ALL: 0}, BinLayout: class {},
    ActorAlign: {CENTER: 1, START: 2}, Orientation: {VERTICAL: 1},
    GrabState: {ALL: 3}, EventType: {KEY_PRESS: 1}, EventFlags: {FLAG_REPEATED: 4},
    AnimationMode: {EASE_OUT_QUAD: 5, EASE_OUT_EXPO: 6, EASE_OUT_QUINT: 7},
    ModifierType: {CONTROL_MASK: 4, MOD1_MASK: 8, SHIFT_MASK: 1, MOD4_MASK: 64},
    OffscreenRedirect: {ALWAYS: 0, AUTOMATIC_FOR_OPACITY: 1},
    TextDirection: {RTL: 2},
    EVENT_STOP: true, EVENT_PROPAGATE: false,
    ...${JSON.stringify(KEYS)},
};
`,
        'resource:///gm-test/Shell.js': 'export default {ActionMode: {SYSTEM_MODAL: 1}};',
        'resource:///gm-test/St.js': `
const state = globalThis.gmSearchPopup;
class Widget {
    constructor(properties) {
        Object.assign(this, properties);
        this.signals = {};
        this.owners = {};
        this.children = [];
        this.pseudo = new Set();
        this.clutter_text = this;
        this.vadjustment = {
            value: 0,
            remove_transition() { this.target = undefined; },
        };
        if (this.child)
            this.child.parent = this;
    }
    add_constraint() {}
    add_child(child) { child.parent = this; this.children.push(child); }
    get_first_child() { return this.children[0] ?? null; }
    connect(signal, handler) { this.signals[signal] = handler; }
    connectObject(signal, handler, owner) {
        this.connect(signal, handler);
        this.owners[signal] = owner;
    }
    disconnectObject(owner) {
        for (const signal of Object.keys(this.owners)) {
            if (this.owners[signal] !== owner)
                continue;
            delete this.signals[signal];
            delete this.owners[signal];
        }
    }
    emit(signal, ...args) { return this.signals[signal](this, ...args); }
    destroy() { globalThis.gmSearchPopup.events.push('destroy'); }
    destroy_all_children() { this.children = []; }
    get_text() { return this.text ?? ''; }
    set_text(text) { this.text = text; this.signals['text-changed']?.(this); }
    set_markup(markup) { this.markup = markup; }
    set_style(style) { this.style = style; }
    get_stage() { return this === state.actor ? state.stage : this.parent?.get_stage(); }
    get_theme_node() {
        const scale = state.themeContext.scale_factor;
        const max = this.style?.match(/max-height: (\\d+)px/);
        return {
            get_background_color: () => ({red: 1, green: 2, blue: 3}),
            get_max_height: () => max ? Number(max[1]) * scale : -1,
            get_length: () => 6 * scale,
            get_vertical_padding: () => 0,
            get_border_width: () => 0,
        };
    }
    get_preferred_height() {
        const rowHeight = 30 * state.themeContext.scale_factor;
        if (this.style_class === 'global-menu-search-results')
            return [0, Math.min(this.child.children.length * rowHeight, this.get_theme_node().get_max_height())];
        return [0, rowHeight];
    }
    allocateHeight(height) {
        this.paintedHeight = height;
        this.emit('notify::allocation');
    }
    get_allocation_box() { return {get_height: () => this.paintedHeight}; }
    has_allocation() { return state.allocated ?? false; }
    remove_transition(name) { if (name === 'height') this.finishHeight = null; }
    add_style_pseudo_class(name) { this.pseudo.add(name); }
    remove_style_pseudo_class(name) { this.pseudo.delete(name); }
    set track_hover(value) { if (!value) this.pseudo.delete('hover'); }
    set_pivot_point(x, y) { this.pivot = [x, y]; }
    set(properties) { Object.assign(this, properties); }
    remove_all_transitions() { this.finishFade?.(); }
    ease({onStopped, onComplete, duration, mode, ...properties}) {
        if (!this.get_stage()) {
            Object.assign(this, properties);
            return;
        }
        globalThis.gmSearchPopup.eases.push({duration, ...properties});
        if ('height' in properties && state.deferHeight) {
            this.finishHeight = () => {
                this.finishHeight = null;
                this.allocateHeight(properties.height);
                onComplete?.();
            };
            return;
        }
        if (properties.opacity === 255 && globalThis.gmSearchPopup.deferOpen)
            return;
        Object.assign(this, properties);
        if (properties.opacity === 0 && globalThis.gmSearchPopup.deferFade) {
            this.finishFade = () => {
                this.finishFade = null;
                onStopped?.(true);
            };
            return;
        }
        onComplete?.();
        onStopped?.(true);
    }
    add_effect(effect) { this.effect = effect; }
    remove_effect(effect) { if (this.effect === effect) this.effect = null; }
    grab_key_focus() { globalThis.gmSearchPopup.events.push('focus'); }
}
class Button extends Widget {}
export default {
    Widget, BoxLayout: Widget, Entry: Widget, ScrollView: Widget, Label: Widget, Icon: Widget, Button,
    ThemeContext: {get_for_stage: () => state.themeContext},
    Settings: {get: () => ({enable_animations: globalThis.gmSearchPopup.animations ?? false})},
    PolicyType: {NEVER: 1, AUTOMATIC: 2},
    Side: {LEFT: 0, RIGHT: 1, TOP: 2, BOTTOM: 3},
};
`,
        'resource:///org/gnome/shell/misc/animationUtils.js': `
export function ensureActorVisibleInScrollView(scroll, button) {
    const index = button.parent.children.indexOf(button);
    if (index > 7)
        scroll.vadjustment.target = index - 7;
    else if (index < scroll.vadjustment.value)
        scroll.vadjustment.target = index;
}
`,
        'resource:///org/gnome/shell/ui/main.js': `
const state = globalThis.gmSearchPopup;
export const layoutManager = {
    focusMonitor: {index: 2},
    primaryMonitor: state.monitor,
    getWorkAreaForMonitor(index) {
        state.monitorIndex = index;
        return state.workAreas?.[index] ?? state.workArea ?? state.monitor;
    },
    modalDialogGroup: {add_child(actor) { state.actor = actor; }},
    connectObject(_signal, _handler, owner) { state.monitorOwners.add(owner); },
    disconnectObject(owner) { state.monitorOwners.delete(owner); },
};
export const sessionMode = {connect: () => 1, disconnect() {}};
export const extensionManager = {
    connect: (signal, handler) => { state.extensionHandlers.push(handler); return 1; },
    disconnect() {},
};
export const panel = {statusArea: {}};
export function pushModal() {
    state.stage.is_grabbed = true;
    state.events.push('push');
    state.duringPush?.();
    const grab = new state.Signals();
    grab.connect = (signal, handler) => {
        grab.connectObject(signal, handler, signal);
        return signal;
    };
    grab.disconnect = signal => grab.disconnectObject(signal);
    grab.is_revoked = () => false;
    state.grab = grab;
    if (!state.noSeatState)
        state.grab.get_seat_state = () => state.seatState;
    return state.grab;
}
export function popModal(grab) {
    if (grab !== state.grab)
        throw new Error('wrong grab');
    state.stage.is_grabbed = false;
    state.events.push('pop');
}
`,
    },
});

const act = name => dispatched => {
    state.events.push(name);
    dispatched?.();
};
const MENUS = [
    {label: 'File', children: [
        {label: 'New Tab', accel: '<Ctrl>t', onActivate: act('new tab')},
        {label: 'Save', onActivate: act('save')},
        {label: 'Save As…', onActivate: act('save as')},
        {label: 'Export <PNG> & More', onActivate: act('export')},
    ]},
    {label: 'Edit', children: Array.from({length: 12}, (_v, i) => ({label: `Step ${i}`, onActivate: act(`step ${i}`)}))},
];

const key = (symbol, mods = 0) => ({get_key_symbol: () => symbol, get_state: () => mods});

function openPopup(options = {}, menus = MENUS) {
    state.events = [];
    state.eases = [];
    state.seatState = 3;
    state.stage.is_grabbed = false;
    const popup = new MenuSearch(() => menus, 42, {getApp: () => ({id: 'editor', name: 'Editor'}), usageFile: null, ...options});
    popup.open();
    return popup;
}

const wait = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

const press = (popup, symbol, mods) => popup._entry.emit('key-press-event', key(symbol, mods));
const type = (popup, text) => popup._entry.set_text(text);
const rows = popup => popup._list.children.filter(child => child.signals.clicked);
const hint = popup => popup._list.children.find(child => !child.signals.clicked)?.text ?? null;
const selected = popup => popup._results[popup._selected]?.label;

test('a partial modal grab is popped and destroyed without requesting a tree', () => {
    state.events = [];
    state.seatState = 1;
    const popup = new MenuSearch(() => [], 42, {requestMenus: () => { throw new Error('requested a tree after a partial grab'); }});
    popup.open();
    popup.destroy();
    assert.deepEqual(state.events, ['push', 'pop', 'destroy']);
    assert.equal(state.stage.is_grabbed, false);
});

test('a grab without the older seat state method can open and close', () => {
    state.noSeatState = true;
    try {
        const popup = openPopup();
        assert.ok(popup.isOpen);
        popup.destroy();
        assert.deepEqual(state.events, ['push', 'focus', 'pop', 'destroy']);
    } finally {
        delete state.noSeatState;
    }
});

test('a reentrant close during push still pops the returned grab before destroying its actor', () => {
    state.events = [];
    state.seatState = 3;
    const popup = new MenuSearch(() => [], 42);
    state.duringPush = () => popup.close(false);
    try {
        popup.open();
        assert.deepEqual(state.events, ['push', 'pop', 'destroy']);
        assert.equal(state.stage.is_grabbed, false);
    } finally {
        delete state.duringPush;
        popup.destroy();
        state.stage.is_grabbed = false;
    }
});

test('opening takes one menu snapshot before pushing the modal grab', () => {
    state.events = [];
    state.seatState = 3;
    const popup = new MenuSearch(() => {
        state.events.push('snapshot');
        return MENUS;
    }, 42);
    popup.open();
    assert.deepEqual(state.events, ['snapshot', 'push', 'focus']);
    popup.destroy();
});

test('the configured chord closes the popup in modal mode and ignores repeats', () => {
    state.events = [];
    state.seatState = 3;
    const popup = new MenuSearch(() => [], 42);
    popup.open();
    const chord = (code, mods, flags = 0) => state.actor.signals['captured-event'](state.actor, {
        type: () => 1, get_key_code: () => code, get_state: () => mods, get_flags: () => flags,
    });
    assert.equal(chord(65, 0), false);
    assert.equal(chord(65, 64, 4), true);
    assert.ok(state.stage.is_grabbed);
    assert.equal(chord(65, 64), true);
    assert.equal(state.stage.is_grabbed, false);
    assert.deepEqual(state.events, ['push', 'focus', 'pop', 'destroy']);
    popup.destroy();
});

test('entry activation runs the selected result once', () => {
    state.events = [];
    state.seatState = 3;
    const popup = new MenuSearch(() => [], 42);
    popup.open();
    popup._results = [
        {onActivate: () => state.events.push('first result')},
        {onActivate: () => state.events.push('selected result')},
    ];
    popup._selected = 1;

    popup._entry.clutter_text.emit('activate');

    assert.deepEqual(state.events, ['push', 'focus', 'pop', 'destroy', 'selected result']);
});

test('the entry names the app and uses the shell search entry', () => {
    const popup = openPopup();
    assert.equal(popup._entry.hint_text, 'Search Editor menus');
    assert.equal(popup._entry.accessible_name, 'Search Editor menus');
    assert.ok(popup._entry.style_class.split(' ').includes('search-entry'));
    assert.equal(popup._entry.primary_icon.icon_name, 'edit-find-symbolic');
    popup.destroy();
});

test('typing filters, bolds escaped matches and shows path and shortcut', () => {
    const popup = openPopup();
    type(popup, 'png');
    assert.deepEqual(popup._results.map(r => r.label), ['Export <PNG> & More']);
    const [row] = rows(popup);
    const [label, path] = row.child.children;
    assert.equal(label.markup, 'Export &lt;<b>PNG</b>&gt; &amp; More');
    assert.equal(path.text, 'File');
    assert.equal(row.accessible_name, 'File › Export <PNG> & More');
    type(popup, 'ntab');
    const shortcut = rows(popup)[0].child.children[2];
    assert.equal(shortcut.style_class, 'global-menu-accel');
    assert.equal(shortcut.text, 'Ctrl+T');
    assert.ok(rows(popup)[0].pseudo.has('selected'));
    popup.destroy();
});

test('empty, no-hit and recent states', () => {
    const popup = openPopup();
    assert.equal(hint(popup), 'Type to search the menus');
    type(popup, 'zzzz');
    assert.equal(hint(popup), 'No matching menu items');
    type(popup, 'save');
    press(popup, KEYS.KEY_Down);
    press(popup, KEYS.KEY_Return);
    assert.equal(state.events.at(-1), 'save as');

    popup.open();
    assert.deepEqual(popup._results.map(r => r.label), ['Save As…']);
    assert.equal(hint(popup), null);
    assert.ok(rows(popup)[0].pseudo.has('selected'));
    popup.destroy();

    const empty = openPopup({}, []);
    assert.equal(hint(empty), 'This app has no menus to search');
    type(empty, 'save');
    assert.equal(hint(empty), 'No matching menu items');
    empty.destroy();
});

test('recent commands come back after a restart through the usage file in the user cache', async () => {
    const path = `${GLib.dir_make_tmp('gm-usage-XXXXXX')}/search-usage.json`;
    const popup = openPopup({usageFile: path});
    await wait(30);
    type(popup, 'save');
    press(popup, KEYS.KEY_Down);
    assert.ok(!GLib.file_test(path, GLib.FileTest.EXISTS), 'typing writes nothing');
    press(popup, KEYS.KEY_Return);
    assert.equal(state.events.at(-1), 'save as');
    assert.ok(!GLib.file_test(path, GLib.FileTest.EXISTS), 'an activation waits for the debounce');
    popup.destroy();
    await wait(50);
    assert.ok(GLib.file_test(path, GLib.FileTest.EXISTS), 'disable saves');

    const options = {getApp: () => ({id: 'editor', name: 'Editor'}), usageFile: path};
    const restarted = new MenuSearch(() => MENUS, 42, options);
    await wait(50);
    state.seatState = 3;
    restarted.open();
    assert.deepEqual(restarted._results.map(r => r.label), ['Save As…']);
    restarted.destroy();

    const other = new MenuSearch(() => MENUS, 42, {...options, getApp: () => ({id: 'viewer', name: 'Viewer'})});
    await wait(50);
    other.open();
    assert.deepEqual(other._results, [], 'usage stays with its app');
    other.destroy();
    assert.equal(new MenuSearch(() => [], 42)._store._file.get_path(), `${CACHE}/global-menu/search-usage.json`);
});

test('a refused activation leaves the command out of recent items', () => {
    const popup = openPopup({}, [{label: 'Save', onActivate: () => {}}]);
    type(popup, 'save');
    press(popup, KEYS.KEY_Return);
    popup.open();
    assert.deepEqual(popup._results, []);
    assert.equal(hint(popup), 'Type to search the menus');
    popup.destroy();
});

test('duplicate labels retain the selected action after an unrelated menu change', () => {
    const first = {label: 'Open', accel: '<Ctrl>o', onActivate: act('first open')};
    const second = {label: 'Open', accel: '<Ctrl>p', onActivate: act('second open')};
    const file = {label: 'File', children: [first, second]};
    const popup = openPopup({}, [file]);
    type(popup, 'open');
    press(popup, KEYS.KEY_Down);
    assert.equal(popup._results[popup._selected].accel, second.accel);
    file.children = [{...first}, {label: 'Save', onActivate: act('save')}, {...second}];
    popup.refresh();
    assert.equal(popup._results[popup._selected].accel, second.accel);
    press(popup, KEYS.KEY_Return);
    assert.equal(state.events.at(-1), 'second open');
    popup.destroy();
});

test('loading shows a quiet row and a refresh keeps the text and the selection', () => {
    let loading = true;
    let menus = [{label: 'File', children: [{label: 'Save', onActivate: act('save')}, {label: 'Save All', onActivate: act('save all')}]}];
    state.events = [];
    state.seatState = 3;
    state.stage.is_grabbed = false;
    let requests = 0;
    const popup = new MenuSearch(() => menus, 42, {
        isLoading: () => loading,
        requestMenus: () => requests++,
    });
    popup.open();
    assert.equal(requests, 1);
    assert.equal(hint(popup), 'Loading menus…');
    type(popup, 'sav');
    press(popup, KEYS.KEY_Down);
    assert.equal(selected(popup), 'Save All');
    assert.equal(hint(popup), 'Loading menus…');

    loading = false;
    menus = [{label: 'File', children: [
        {label: 'Save Copy', onActivate: act('save copy')},
        {label: 'Save', onActivate: act('save')},
        {label: 'Save All', onActivate: act('save all')},
    ]}];
    popup.refresh();
    assert.equal(popup._entry.get_text(), 'sav');
    assert.equal(selected(popup), 'Save All');
    assert.equal(hint(popup), null);
    assert.equal(rows(popup).length, 3);
    popup.destroy();
});

test('arrow, page and home and end keys move the selection', () => {
    const popup = openPopup();
    type(popup, 'step');
    assert.equal(selected(popup), 'Step 0');
    press(popup, KEYS.KEY_Up);
    assert.equal(selected(popup), 'Step 11', 'up wraps');
    press(popup, KEYS.KEY_Down);
    assert.equal(selected(popup), 'Step 0', 'down wraps');
    press(popup, KEYS.KEY_Page_Down);
    assert.equal(selected(popup), 'Step 8');
    press(popup, KEYS.KEY_Page_Down);
    assert.equal(selected(popup), 'Step 11');
    press(popup, KEYS.KEY_Page_Up);
    assert.equal(selected(popup), 'Step 3');
    assert.equal(press(popup, KEYS.KEY_Home), false, 'home moves the cursor while text is typed');
    assert.equal(selected(popup), 'Step 3');
    assert.equal(press(popup, KEYS.KEY_End, 4), true);
    assert.equal(selected(popup), 'Step 11');
    assert.equal(press(popup, KEYS.KEY_Home, 4), true);
    assert.equal(selected(popup), 'Step 0');
    assert.equal(press(popup, KEYS.KEY_a), false);
    popup.destroy();
});

test('escape clears the text first and closes on an empty entry', () => {
    const popup = openPopup();
    type(popup, 'save');
    press(popup, KEYS.KEY_Escape);
    assert.equal(popup._entry.get_text(), '');
    assert.ok(state.stage.is_grabbed);
    press(popup, KEYS.KEY_Escape);
    assert.equal(state.stage.is_grabbed, false);
    assert.equal(popup._backdrop, null);
});

test('pointer motion selects a row and a click runs it', () => {
    const popup = openPopup();
    type(popup, 'step');
    const target = rows(popup)[2];
    target.emit('motion-event');
    assert.equal(selected(popup), 'Step 2');
    assert.ok(target.pseudo.has('selected'));
    assert.ok(!rows(popup)[0].pseudo.has('selected'));
    target.emit('clicked');
    assert.equal(state.events.at(-1), 'step 2');
    assert.equal(state.stage.is_grabbed, false);
});

test('a click outside closes', () => {
    const popup = openPopup();
    state.actor.emit('button-press-event');
    assert.equal(popup._backdrop, null);
    assert.equal(state.stage.is_grabbed, false);
});

test('open rises and scales in from the top centre, close fades and shrinks, and the actors go after it', () => {
    const popup = openPopup();
    const box = popup._box;
    assert.deepEqual(box.pivot, [0.5, 0]);
    assert.deepEqual(state.eases, [
        {duration: 150, opacity: 140},
        {duration: 220, opacity: 255, scale_x: 1, scale_y: 1, translation_y: 0},
    ], 'the initial hint fades along with the box');
    popup.close();
    assert.deepEqual(state.eases.at(-1), {duration: 140, opacity: 0, scale_x: 0.98, scale_y: 0.98});
    assert.equal(state.actor.reactive, false);
    assert.deepEqual(state.events.slice(-2), ['pop', 'destroy']);
});

test('popup signals have a shared owner and disconnect when closed', () => {
    const popup = openPopup();
    const {actor} = state;
    type(popup, 'new tab');
    const entryText = popup._entry.clutter_text;
    const box = popup._box;
    const row = rows(popup)[0];
    for (const [source, count] of [[actor, 2], [box, 1], [entryText, 3], [row, 3]]) {
        assert.equal(Object.keys(source.owners).length, count);
        assert.ok(Object.values(source.owners).every(owner => owner === actor));
    }
    type(popup, 'step');
    assert.deepEqual(Object.keys(row.signals), []);
    popup.close();
    for (const source of [actor, box, entryText])
        assert.deepEqual(Object.keys(source.signals), []);
    popup.destroy();
});

test('disable tears down an actor that is still fading out', () => {
    const popup = openPopup();
    const {actor} = state;
    const box = popup._box;
    assert.ok(state.monitorOwners.has(actor));
    state.deferFade = true;
    try {
        popup.close();
        assert.equal(state.events.at(-1), 'pop');
        assert.ok(box.finishFade);
        popup.destroy();
        assert.equal(state.monitorOwners.has(actor), false);
        assert.equal(box.finishFade, null);
        assert.deepEqual(Object.keys(actor.signals), []);
        assert.equal(state.events.filter(event => event === 'destroy').length, 1);
    } finally {
        state.deferFade = false;
        popup.destroy();
    }
});

test('search uses theme typography', () => {
    const css = readSource('stylesheet.css');
    assert.ok(!/\.global-menu-search[^{}]*\{[^}]*font-size:/u.test(css));
});

test('the motion comments follow the comment rules', () => {
    const comments = readSource('menuSearch.js').split('\n').map(line => line.trim()).filter(line => line.startsWith('//'));
    assert.ok(comments.includes('// spotlight keeps the field a fifth of the way down the work area'));
    for (const comment of comments)
        assert.ok(comment === comment.toLowerCase() && !comment.endsWith('.'), comment);
});

test('the readme describes a ranking boost and recents before typing', () => {
    const section = readSource('../README.md').split('## Search in menus')[1].split('\n## ')[0];
    assert.ok(/can rank higher/u.test(section));
    assert.ok(/before you type/u.test(section.replace(/\s+/gu, ' ')));
});

const settingsHandlers = new Map();
const settings = {
    connect: (signal, handler) => { settingsHandlers.set(signal, handler); return 1; },
    disconnect() {},
    get_string: () => '',
    get_boolean: name => name === 'blur-popups',
    get_int: name => ({'popup-blur-sigma': state.sigma ?? 30, 'popup-corner-radius': 12, 'popup-opacity': 65, 'menu-font-size': state.fontSize ?? 0})[name] ?? 0,
    get_double: () => 0.8,
};

test('the search box gets the menus surface and blur my shell popup blur', () => {
    const removed = [];
    const effects = {
        new_native_dynamic_gaussian_blur_effect: props => ({...props}),
        remove: effect => removed.push(effect),
    };
    globalThis.global.blur_my_shell = {_effects_manager: effects};
    state.extensionHandlers = [];
    const manager = createManager(settings);
    try {
        const popup = openPopup();
        const box = popup._box;
        assert.ok(box.style.includes('border-radius: 12px;'));
        assert.ok(box.style.includes('background-color: rgba(1, 2, 3, 0.65);'));
        assert.deepEqual(box.effect, {unscaled_radius: 60, brightness: 0.8, corner_radius: 12});

        state.sigma = 10;
        settingsHandlers.get('changed::popup-blur-sigma')();
        assert.equal(box.effect.unscaled_radius, 20, 'settings changes reach the open search');

        const effect = box.effect;
        popup.close();
        assert.deepEqual(removed, [effect]);
        assert.equal(box._globalMenuBlur, null);
    } finally {
        delete state.sigma;
        manager.destroy();
        delete globalThis.global.blur_my_shell;
    }
});

test('the monitor size limits survive appearance and font setting updates', () => {
    const manager = createManager(settings);
    const popup = openPopup();
    const box = popup._box;
    const checkLimits = () => {
        assert.ok(box.style.includes('max-width: 448px;'));
        assert.ok(box.style.includes('max-height: 220px;'));
    };
    try {
        checkLimits();
        state.fontSize = 12;
        settingsHandlers.get('changed::menu-font-size')();
        checkLimits();
        assert.ok(box.style.includes('font-size: 12pt;'));
    } finally {
        delete state.fontSize;
        popup.destroy();
        manager.destroy();
    }
});

test('the search has no blur without blur my shell or its factory and never throws', () => {
    for (const shell of [undefined, {_effects_manager: {remove() {}}}, {_effects_manager: {
        new_native_dynamic_gaussian_blur_effect: () => { throw new Error('blur creation failed'); },
        remove() {},
    }}]) {
        if (shell)
            globalThis.global.blur_my_shell = shell;
        const manager = createManager(settings);
        try {
            const popup = openPopup();
            assert.equal(popup._box.effect, undefined);
            assert.ok(state.stage.is_grabbed);
            popup.destroy();
        } finally {
            manager.destroy();
            delete globalThis.global.blur_my_shell;
        }
    }
});

test('blur my shell going away removes the blur from an open search', () => {
    const effects = {new_native_dynamic_gaussian_blur_effect: props => ({...props}), remove() {}};
    globalThis.global.blur_my_shell = {_effects_manager: effects};
    state.extensionHandlers = [];
    const manager = createManager(settings);
    try {
        const popup = openPopup();
        assert.ok(popup._box.effect);
        delete globalThis.global.blur_my_shell;
        state.extensionHandlers.forEach(handler => handler(null, {uuid: 'blur-my-shell@aunetx'}));
        assert.equal(popup._box.effect, null);
        popup.destroy();
    } finally {
        manager.destroy();
    }
});

test('the field sits a fifth down the work area and stays put while results change', () => {
    state.workArea = {x: 120, y: 250, width: 400, height: 250};
    try {
        const popup = openPopup();
        const area = state.actor.children[0];
        const box = popup._box;
        assert.deepEqual([area.x, area.y, area.width, area.height], [120, 300, 400, 188]);
        assert.equal(box.y_align, 2, 'results grow downward under the field');
        assert.equal(box.y_expand, true, 'bin layout ignores y_align without expand');
        assert.ok(!area.clip_to_allocation, 'the opening rise is not clipped');
        const place = () => [area.x, area.y, area.height, box.y, box.translation_y, box.scale_y, box.y_align];
        const before = place();
        for (const text of ['step', 'zzzz', 'save', '']) {
            type(popup, text);
            assert.deepEqual(place(), before, text);
        }
        popup.destroy();
    } finally {
        delete state.workArea;
    }
});

test('placement uses the focused window monitor and falls back to primary with no window', () => {
    const {display} = globalThis.global;
    const focus = display.focus_window;
    state.workAreas = {1: {x: 700, y: 0, width: 500, height: 400}};
    try {
        display.focus_window = {get_monitor: () => 1};
        const focused = openPopup();
        assert.equal(state.monitorIndex, 1);
        assert.equal(state.actor.children[0].x, 700);
        focused.destroy();

        display.focus_window = null;
        const primary = openPopup();
        assert.equal(state.monitorIndex, state.monitor.index);
        assert.equal(state.actor.children[0].x, state.monitor.x);
        primary.destroy();
    } finally {
        display.focus_window = focus;
        delete state.workAreas;
    }
});

test('work area and scale changes refit the open popup and disconnect on close', () => {
    const {display} = globalThis.global;
    const manager = createManager(settings);
    const popup = openPopup();
    const area = state.actor.children[0];
    const box = popup._box;
    try {
        type(popup, 'step');
        state.workArea = {x: 40, y: 60, width: 400, height: 250};
        display.emit('workareas-changed');
        assert.deepEqual([area.x, area.y, area.width, area.height], [40, 110, 400, 188]);
        assert.ok(box.style.includes('max-width: 368px; max-height: 164px;'));
        assert.equal(popup._scroll.style, 'max-height: 128px;');

        state.scale = 2;
        state.themeContext.emit('changed');
        assert.ok(box.style.includes('max-width: 168px; max-height: 70px;'));
        assert.ok(box.style.includes('border-radius: 12px;'));
        assert.equal(popup._scroll.style, 'max-height: 34px;');
        assert.equal(popup._entry.get_text(), 'step');

        popup.close();
        assert.equal(display.handlers.size, 0);
        assert.equal(state.themeContext.handlers.size, 0);
    } finally {
        delete state.workArea;
        delete state.scale;
        popup.destroy();
        manager.destroy();
    }
});

test('the list height eases when the row count changes and stays inside the work area', () => {
    state.workArea = {x: 0, y: 0, width: 480, height: 200};
    try {
        const popup = openPopup();
        const scroll = popup._scroll;
        scroll.allocateHeight(60);
        state.eases = [];
        type(popup, 'png');
        assert.deepEqual(state.eases.filter(ease => 'height' in ease), [{duration: 180, height: 30}]);
        assert.equal(scroll.height, -1, 'natural layout resumes after the ease');

        scroll.allocateHeight(30);
        state.eases = [];
        type(popup, 'step');
        assert.equal(scroll.style, 'max-height: 88px;', 'only the entry and gap consume the content cap');
        assert.deepEqual(state.eases.filter(ease => 'height' in ease), [{duration: 180, height: 88}], 'capped by the room left');
        assert.equal(scroll.get_preferred_height(-1)[1], 88, 'natural layout lands at the same height');
        popup.destroy();
    } finally {
        delete state.workArea;
    }
});

test('rapid height changes start from the last allocated height until a new frame lands', () => {
    state.deferHeight = true;
    const popup = openPopup();
    try {
        const scroll = popup._scroll;
        scroll.allocateHeight(30);
        type(popup, 'step');
        const first = scroll.finishHeight;
        assert.ok(first);
        assert.equal(scroll.height, 30);
        assert.equal(scroll.has_allocation(), false, 'relayout queued for the next frame');

        type(popup, 'save');
        assert.ok(scroll.finishHeight && scroll.finishHeight !== first);
        assert.equal(scroll.height, 30);
        assert.deepEqual(state.eases.filter(ease => 'height' in ease), [
            {duration: 180, height: 184}, {duration: 180, height: 60},
        ]);

        scroll.allocateHeight(44);
        type(popup, 'png');
        assert.equal(scroll.height, 44, 'retarget from the intermediate allocation');
        scroll.finishHeight();
        assert.equal(scroll.height, -1);
        assert.equal(scroll.paintedHeight, 30);
    } finally {
        delete state.deferHeight;
        popup.destroy();
    }
});

test('closing while opening and reopening while closing ease from the current values', () => {
    state.deferOpen = true;
    state.scale = 2;
    try {
        const popup = openPopup();
        const first = popup._box;
        assert.deepEqual([first.opacity, first.scale_x, first.scale_y, first.translation_y], [0, 0.96, 0.96, -16], 'the rise is in logical pixels');
        first.set({opacity: 120, scale_x: 0.97, scale_y: 0.97, translation_y: -5});
        state.deferFade = true;
        popup.close();
        assert.deepEqual(state.eases.at(-1), {duration: 140, opacity: 0, scale_x: 0.97, scale_y: 0.97}, 'a close mid-open never grows back');
        assert.ok(first.finishFade);

        first.set({opacity: 50, scale_x: 0.975, scale_y: 0.975, translation_y: -2});
        state.events = [];
        popup.open();
        const second = popup._box;
        assert.ok(second !== first);
        assert.equal(first.finishFade, null, 'the fading actor is finished, not left behind');
        assert.equal(state.events.filter(event => event === 'destroy').length, 1);
        assert.deepEqual([second.opacity, second.scale_x, second.scale_y, second.translation_y], [50, 0.975, 0.975, -2]);
        assert.deepEqual(state.eases.at(-1), {duration: 220, opacity: 255, scale_x: 1, scale_y: 1, translation_y: 0});
        popup.destroy();
        assert.equal(popup._closing, null);
        assert.equal(popup.isOpen, false);
    } finally {
        delete state.deferOpen;
        delete state.scale;
        state.deferFade = false;
    }
});

test('with animations off an activation closes at once and no timer of ours runs', () => {
    state.animations = false;
    try {
        const popup = openPopup();
        type(popup, 'png');
        press(popup, KEYS.KEY_Return);
        assert.equal(popup.isOpen, false);
        assert.equal(popup._flashId, 0);
        assert.equal(state.events.at(-1), 'export');
    } finally {
        delete state.animations;
    }
});

test('with animations on the chosen row flashes, keys wait, then the popup closes once', async () => {
    state.animations = true;
    try {
        const popup = openPopup();
        type(popup, 'png');
        const [row] = rows(popup);
        row.pseudo.add('hover');
        press(popup, KEYS.KEY_Return);
        assert.ok(row.pseudo.has('active'), 'the theme active look flashes');
        assert.ok(!row.pseudo.has('selected') && !row.pseudo.has('hover'), 'the theme active state has precedence');
        assert.equal(row.style, 'transition-duration: 0ms;');
        assert.ok(popup.isOpen, 'still open during the flash');
        assert.equal(press(popup, KEYS.KEY_a), true, 'typed keys are held during the flash');
        press(popup, KEYS.KEY_Return);
        popup._entry.clutter_text.emit('activate');
        await wait(150);
        assert.equal(popup.isOpen, false);
        assert.equal(popup._flashId, 0);
        assert.equal(state.events.filter(event => event === 'export').length, 1);

        const again = openPopup();
        type(again, 'png');
        press(again, KEYS.KEY_Return);
        again.close();
        assert.equal(again._flashId, 0, 'close drops the flash timer');
        await wait(150);
        assert.ok(!state.events.includes('export'), 'a close during the flash runs nothing');
        again.destroy();
    } finally {
        delete state.animations;
    }
});

test('a grab revoked during the flash closes the popup and runs nothing', async () => {
    state.animations = true;
    try {
        const popup = openPopup();
        type(popup, 'png');
        press(popup, KEYS.KEY_Return);
        assert.ok(popup.isOpen);
        state.grab.is_revoked = () => true;
        await wait(150);
        assert.equal(popup.isOpen, false);
        assert.equal(popup._flashId, 0);
        assert.ok(state.events.includes('pop'));
        assert.ok(!state.events.includes('export'));
        popup.destroy();
    } finally {
        delete state.animations;
    }
});

test('a grab revoked and restored during the flash cancels the activation', async () => {
    state.animations = true;
    const popup = openPopup();
    try {
        type(popup, 'png');
        press(popup, KEYS.KEY_Return);
        const {grab} = state;
        grab.is_revoked = () => true;
        grab.emit('notify::revoked');
        grab.is_revoked = () => false;
        grab.emit('notify::revoked');
        await wait(150);
        assert.equal(popup.isOpen, false);
        assert.ok(!state.events.includes('export'));
        assert.equal(grab.handlers.size, 0);
    } finally {
        popup.destroy();
        delete state.animations;
    }
});

test('Enter and click capture the chosen action and revision before the flash', async () => {
    state.animations = true;
    try {
        for (const activate of [popup => press(popup, KEYS.KEY_Return), popup => rows(popup)[0].emit('clicked')]) {
            let revision = 1;
            let activated;
            const popup = openPopup({getMenuRevision: () => revision}, [{
                label: 'Save', onActivate: (_dispatched, chosenRevision) => { activated = chosenRevision; },
            }]);
            type(popup, 'save');
            const [row] = rows(popup);
            row.pseudo.add('hover');
            activate(popup);
            row.pseudo.delete('active');
            row.emit('notify::pressed');
            assert.ok(row.pseudo.has('active'), 'the flash survives the button release');
            assert.ok(!row.pseudo.has('hover'));
            revision++;
            popup.refresh();
            assert.ok(popup.isOpen);
            await wait(150);
            assert.equal(activated, 1);
            assert.equal(popup.isOpen, false);
            popup.destroy();
        }
    } finally {
        delete state.animations;
    }
});

test('rows rise in with a short stagger on first fill and only new rows move after that', () => {
    const popup = openPopup();
    assert.equal(hint(popup), 'Type to search the menus');
    const rowEases = () => state.eases.filter(ease => 'delay' in ease);
    state.eases = [];
    type(popup, 'step');
    assert.deepEqual(rowEases().map(ease => ease.delay), [0, 16, 32, 48, 64, 80, 96, 112], 'first 8 rows only');
    assert.ok(rowEases().every(ease => ease.duration === 80 && ease.opacity === 255 && ease.translation_y === 0));
    assert.ok(112 + 80 < 200, 'the whole stagger stays under 200 ms');
    assert.ok(rows(popup).slice(8).every(row => row.translation_y === undefined));

    state.eases = [];
    type(popup, 'step 1');
    assert.deepEqual(rowEases(), [], 'narrowing moves nothing');
    type(popup, 'png');
    assert.deepEqual(rowEases().map(ease => ease.delay), [0], 'a new row moves without a stagger');

    state.eases = [];
    type(popup, 'zzzz');
    assert.deepEqual(state.eases, [{duration: 150, opacity: 140}], 'the no-results state fades in');
    const label = popup._list.get_first_child();
    state.eases = [];
    type(popup, 'zzzzz');
    assert.deepEqual(state.eases, [], 'the same state does not fade again');
    assert.equal(popup._list.get_first_child(), label, 'an unchanged hint keeps its running fade');
    popup.destroy();
});

test('the theme selected look follows up and down and crossfades between rows', () => {
    const popup = openPopup();
    type(popup, 'step');
    const marked = () => rows(popup).flatMap((row, i) => row.pseudo.has('selected') ? [i] : []);
    assert.deepEqual(marked(), [0]);
    press(popup, KEYS.KEY_Down);
    assert.deepEqual(marked(), [1]);
    press(popup, KEYS.KEY_Down);
    assert.deepEqual(marked(), [2]);
    press(popup, KEYS.KEY_Up);
    assert.deepEqual(marked(), [1]);
    press(popup, KEYS.KEY_Up);
    press(popup, KEYS.KEY_Up);
    assert.deepEqual(marked(), [11]);
    assert.ok(/\.global-menu-search \.global-menu-search-result \{\s*transition-duration: 120ms;\s*\}/u.test(readSource('stylesheet.css')));
    popup.destroy();
});

test('home cancels an in-flight end scroll when the first row is still visible', () => {
    state.allocated = true;
    const popup = openPopup();
    try {
        type(popup, 'step');
        const adjustment = popup._scroll.vadjustment;
        press(popup, KEYS.KEY_End, 4);
        assert.equal(adjustment.target, 4);
        press(popup, KEYS.KEY_Home, 4);
        assert.equal(selected(popup), 'Step 0');
        assert.equal(adjustment.target, undefined);
        assert.equal(adjustment.value, 0);
    } finally {
        popup.destroy();
        delete state.allocated;
    }
});

await run();
