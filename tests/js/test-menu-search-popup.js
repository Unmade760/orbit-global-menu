import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {EXT_DIR, importWithStubs} from './lib/stubbed.js';

const state = globalThis.gmSearchPopup = {
    monitor: {x: 100, y: 210, width: 480, height: 320},
    stage: {is_grabbed: false},
    events: [],
    seatState: 0,
};
globalThis.global = {
    stage: state.stage,
    display: {get_keybinding_action: (code, mods) => code === 65 && mods === 64 ? 42 : 0},
};

const [, bytes] = GLib.file_get_contents(`${EXT_DIR}/menuSearch.js`);
const {MenuSearch} = await importWithStubs('menuSearch.js', {
    locals: {
        'menuSearch.js': new TextDecoder().decode(bytes)
            .replace("'gi://Clutter'", "'resource:///gm-test/Clutter.js'")
            .replace("'gi://Shell'", "'resource:///gm-test/Shell.js'")
            .replace("'gi://St'", "'resource:///gm-test/St.js'"),
    },
    resources: {
        'resource:///gm-test/Clutter.js': `
export default {
    BindConstraint: class {}, BindCoordinate: {ALL: 0}, BinLayout: class {},
    ActorAlign: {CENTER: 1, START: 2}, Orientation: {VERTICAL: 1},
    GrabState: {ALL: 3}, EventType: {KEY_PRESS: 1}, EventFlags: {FLAG_REPEATED: 4},
    EVENT_STOP: true, EVENT_PROPAGATE: false,
};
`,
        'resource:///gm-test/Shell.js': 'export default {ActionMode: {SYSTEM_MODAL: 1}};',
        'resource:///gm-test/St.js': `
class Widget {
    constructor(properties) {
        Object.assign(this, properties);
        this.signals = {};
        this.clutter_text = this;
        this.vadjustment = {remove_transition() {}};
    }
    add_constraint() {}
    add_child() {}
    connect(signal, handler) { this.signals[signal] = handler; }
    emit(signal) { this.signals[signal](this); }
    destroy() { globalThis.gmSearchPopup.events.push('destroy'); }
    destroy_all_children() {}
    get_text() { return ''; }
    grab_key_focus() { globalThis.gmSearchPopup.events.push('focus'); }
}
export default {
    Widget, BoxLayout: Widget, Entry: Widget, ScrollView: Widget, Label: Widget,
    ThemeContext: {get_for_stage: () => ({scale_factor: 1})},
    PolicyType: {NEVER: 1, AUTOMATIC: 2},
};
`,
        'resource:///org/gnome/shell/misc/animationUtils.js':
            'export function ensureActorVisibleInScrollView() {}',
        'resource:///org/gnome/shell/ui/main.js': `
const state = globalThis.gmSearchPopup;
export const layoutManager = {
    focusMonitor: state.monitor,
    modalDialogGroup: {add_child(actor) { state.actor = actor; }},
    connectObject() {},
};
export function pushModal() {
    state.stage.is_grabbed = true;
    state.events.push('push');
    return state.grab = {get_seat_state: () => state.seatState, is_revoked: () => false};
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

test('a partial modal grab is popped and destroyed before indexing', () => {
    state.events = [];
    state.seatState = 1;
    const popup = new MenuSearch(() => { throw new Error('indexed after a partial grab'); }, 42);
    popup.open();
    popup.destroy();
    assert.deepEqual(state.events, ['push', 'pop', 'destroy']);
    assert.equal(state.stage.is_grabbed, false);
});

test('the configured chord closes the popup in modal mode and ignores repeats', () => {
    state.events = [];
    state.seatState = 3;
    const popup = new MenuSearch(() => [], 42);
    popup.open();
    const press = (code, mods, flags = 0) => state.actor.signals['captured-event'](state.actor, {
        type: () => 1, get_key_code: () => code, get_state: () => mods, get_flags: () => flags,
    });
    assert.equal(press(65, 0), false);
    assert.equal(press(65, 64, 4), true);
    assert.ok(state.stage.is_grabbed);
    assert.equal(press(65, 64), true);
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

await run();
