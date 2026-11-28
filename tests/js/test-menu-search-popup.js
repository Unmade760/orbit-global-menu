import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {EXT_DIR, importWithStubs} from './lib/stubbed.js';

const state = globalThis.gmSearchPopup = {
    monitor: {x: 100, y: 210, width: 480, height: 320},
    stage: {is_grabbed: false},
    events: [],
    eases: [],
    seatState: 0,
    monitorOwners: new Set(),
    extensionHandlers: [],
};
globalThis.global = {
    stage: state.stage,
    display: {focus_window: {}, get_keybinding_action: (code, mods) => code === 65 && mods === 64 ? 42 : 0},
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
        'menuSearch.js': `${stubGi('menuSearch.js')}
export {createManager} from './appearance.js';`,
        'appearance.js': stubGi('appearance.js'),
    },
    resources: {
        'resource:///gm-test/Clutter.js': `
export default {
    BindConstraint: class {}, BindCoordinate: {ALL: 0}, BinLayout: class {},
    ActorAlign: {CENTER: 1, START: 2}, Orientation: {VERTICAL: 1},
    GrabState: {ALL: 3}, EventType: {KEY_PRESS: 1}, EventFlags: {FLAG_REPEATED: 4},
    AnimationMode: {EASE_OUT_QUAD: 5},
    ModifierType: {CONTROL_MASK: 4, MOD1_MASK: 8, SHIFT_MASK: 1, MOD4_MASK: 64},
    OffscreenRedirect: {ALWAYS: 0, AUTOMATIC_FOR_OPACITY: 1},
    TextDirection: {RTL: 2},
    EVENT_STOP: true, EVENT_PROPAGATE: false,
    ...${JSON.stringify(KEYS)},
};
`,
        'resource:///gm-test/Shell.js': 'export default {ActionMode: {SYSTEM_MODAL: 1}};',
        'resource:///gm-test/St.js': `
class Widget {
    constructor(properties) {
        Object.assign(this, properties);
        this.signals = {};
        this.owners = {};
        this.children = [];
        this.pseudo = new Set();
        this.clutter_text = this;
        this.vadjustment = {remove_transition() {}};
    }
    add_constraint() {}
    add_child(child) { this.children.push(child); }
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
    get_stage() { return globalThis.gmSearchPopup.stage; }
    get_theme_node() { return {get_background_color: () => ({red: 1, green: 2, blue: 3})}; }
    get_preferred_height() { return [0, 30]; }
    has_allocation() { return false; }
    add_style_pseudo_class(name) { this.pseudo.add(name); }
    remove_style_pseudo_class(name) { this.pseudo.delete(name); }
    set_pivot_point(x, y) { this.pivot = [x, y]; }
    set(properties) { Object.assign(this, properties); }
    remove_all_transitions() { this.finishFade?.(); }
    ease({onStopped, onComplete, duration, mode, ...properties}) {
        globalThis.gmSearchPopup.eases.push({duration, ...properties});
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
    ThemeContext: {get_for_stage: () => ({scale_factor: 1})},
    PolicyType: {NEVER: 1, AUTOMATIC: 2},
    Side: {LEFT: 0, RIGHT: 1, TOP: 2},
};
`,
        'resource:///org/gnome/shell/misc/animationUtils.js':
            'export function ensureActorVisibleInScrollView() {}',
        'resource:///org/gnome/shell/ui/main.js': `
const state = globalThis.gmSearchPopup;
export const layoutManager = {
    focusMonitor: state.monitor,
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
    state.grab = {is_revoked: () => false};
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
    const popup = new MenuSearch(() => menus, 42, {getApp: () => ({id: 'editor', name: 'Editor'}), ...options});
    popup.open();
    return popup;
}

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

test('open and close use the modal dialog fade and the actors go after it', () => {
    const popup = openPopup();
    const box = popup._box;
    assert.equal(box.scale_x, undefined, 'no scale of our own');
    assert.deepEqual(state.eases[0], {duration: 100, opacity: 255});
    popup.close();
    assert.deepEqual(state.eases[1], {duration: 100, opacity: 0});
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

test('the fade comment follows the comment rules', () => {
    assert.ok(readSource('menuSearch.js').split('\n').includes('// match the shell modal dialog fade'));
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
        assert.ok(box.style.includes('max-height: 231px;'));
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

await run();
