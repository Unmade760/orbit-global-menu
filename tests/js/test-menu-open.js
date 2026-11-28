import GLib from 'gi://GLib';
import System from 'system';

import {test, run, assert} from './lib/testlib.js';
import {EXT_DIR, importWithStubs} from './lib/stubbed.js';

const state = globalThis.gmMenuOpen = {};
globalThis.global = {get_pointer: () => [0, 0, 0], display: {focus_window: null}};

const decoder = new TextDecoder();
const readSource = name => decoder.decode(GLib.file_get_contents(`${EXT_DIR}/${name}`)[1]);
const stubGi = name => readSource(name).replace(/'gi:\/\/(Clutter|GObject|St)'/g, "'resource:///gm-test/$1.js'");

const {AppNameMenu, NativeMenu, createManager} = await importWithStubs('appNameMenu.js', {
    locals: {
        'appNameMenu.js': `${readSource('appNameMenu.js')}
export {NativeMenu} from './nativeMenu.js';
export {createManager} from './appearance.js';`,
        'appearance.js': stubGi('appearance.js'),
        'menuBarButton.js': stubGi('menuBarButton.js'),
        'panelBar.js': `
export function addBarButton(role, button) {
    const state = globalThis.gmMenuOpen;
    state.buttons.set(role, button);
    button.menu.connect('open-state-changed', (menu, open) => {
        if (open) {
            const previous = state.activeMenu;
            state.activeMenu = menu;
            state.grabs++;
            previous?.close();
        } else if (state.activeMenu === menu) {
            state.activeMenu = null;
        }
    });
}
`,
    },
    resources: {
        'resource:///gm-test/GObject.js': 'export default {registerClass: klass => klass};',
        'resource:///gm-test/Clutter.js': `
export default {
    ActorAlign: {CENTER: 0}, ModifierType: {}, TextDirection: {},
    OffscreenRedirect: {ALWAYS: 0, AUTOMATIC_FOR_OPACITY: 1},
};`,
        'resource:///gm-test/St.js': `
export class Actor {
    constructor(props) { Object.assign(this, props); }
    children = [];
    visible = true;
    add_child(child) { this.children.push(child); }
    get_children() { return this.children; }
    get_stage() { return null; }
    set_style() {}
    add_style_class_name() {}
    remove_style_class_name() {}
    set_offscreen_redirect() {}
    add_effect(effect) { this.effect = effect; }
}
imports.signals.addSignalMethods(Actor.prototype);
export default {Label: Actor, ScrollView: Actor, PolicyType: {NEVER: 0, AUTOMATIC: 1}};`,
        'resource:///org/gnome/shell/misc/animationUtils.js': 'export function ensureActorVisibleInScrollView() {}',
        'resource:///org/gnome/shell/ui/main.js': `
export const sessionMode = {connect: () => 1, disconnect() {}};
export const extensionManager = sessionMode;
export const panel = {statusArea: {}};`,
        'resource:///org/gnome/shell/ui/panelMenu.js': `
import {Actor} from './gm_test_St_js.js';
import {PopupMenu} from './org_gnome_shell_ui_popupMenu_js.js';
export class Button extends Actor {
    constructor(...args) { super(); this._init(...args); }
    _init() { this.menu = new PopupMenu(); this.container = this; }
    get_text_direction() { return 0; }
    destroy() { this.menu.close(); this.emit('destroy'); }
}`,
        'resource:///org/gnome/shell/ui/popupMenu.js': `
import {Actor} from './gm_test_St_js.js';
export const Ornament = {};
export class PopupMenuItem extends Actor {
    constructor(label) { super({label}); this.actor = this; this._delegate = this; }
    setSensitive(enabled) { this.enabled = enabled; }
}
export class PopupSeparatorMenuItem extends PopupMenuItem {}
export class PopupMenuSection extends Actor {
    actor = new Actor({_delegate: this});
    box = new Actor();
    addMenuItem(item) { this.box.add_child(item.actor); }
    removeAll() { this.box.children = []; }
    _getMenuItems() { return this.box.children.map(child => child._delegate); }
    get firstMenuItem() { return this._getMenuItems()[0]; }
    isEmpty() {
        return this._getMenuItems().every(item => !item.visible ||
            item instanceof PopupSeparatorMenuItem ||
            (item instanceof PopupMenuSection && item.isEmpty()));
    }
}
export class PopupMenu extends PopupMenuSection {
    isOpen = false;
    constructor() { super(); this.actor.visible = false; }
    setSourceAlignment() {}
    open() {
        if (this.isOpen || this.isEmpty())
            return false;
        this.isOpen = true;
        this.emit('open-state-changed', true);
        this.actor.visible = true;
        return true;
    }
    close() {
        if (this.isOpen) {
            this.isOpen = false;
            this.actor.visible = false;
            this.emit('open-state-changed', false);
        }
    }
    toggle() { this.isOpen ? this.close() : this.open(); }
}`,
    },
});

const tree = [{label: 'File', children: [{label: 'Save', key: 'save'}]}];
const settings = {
    connect: () => 1, connectObject() {}, disconnect() {},
    get_string: () => '', get_boolean: key => key === 'blur-popups',
    get_int: () => 12, get_double: () => 0.8,
};

function setup() {
    Object.assign(state, {activeMenu: null, grabs: 0, buttons: new Map()});
    let requests = 0;
    const appName = new AppNameMenu('test', settings);
    const native = new NativeMenu({RequestMenuTree: () => requests++}, 'test',
        source => appName.setAppItems(source));
    native.trackAppButton(appName.button);
    return {appName, native, requests: () => requests};
}

function nextIdle() {
    return new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

for (const operation of ['close', 'destroy']) {
    test(`${operation} of the last popup releases its window`, async () => {
        const {appName, native} = setup();
        const display = globalThis.global.display;
        try {
            display.focus_window = {};
            const windowRef = new WeakRef(display.focus_window);
            native.setItems(tree);
            const {menu} = state.buttons.get('test-native-0');
            menu.open();
            assert.equal(menu.isOpen, true);
            display.focus_window = null;
            if (operation === 'close')
                menu.close();
            else
                native.destroy();
            await nextIdle();
            System.gc();
            assert.equal(windowRef.deref(), undefined);
        } finally {
            native.destroy();
            appName.destroy();
            display.focus_window = null;
        }
    });
}

test('desktop click leaves no popup, grab or deferred rebuild before opening a focused name menu', () => {
    const {appName, native} = setup();
    try {
        const {menu, itemsMenu} = appName.button;
        menu.toggle();
        native.setItems(tree);
        assert.deepEqual([menu.isOpen, menu.actor.visible, state.grabs, native.hasMenus()],
            [false, false, 0, true], 'desktop click must not defer the next tree');

        let quits = 0;
        appName.setApp({get_name: () => 'Editor', can_open_new_window: () => false,
            request_quit: () => quits++}, {});
        menu.toggle();
        assert.equal(state.activeMenu, menu);
        const quit = itemsMenu._getMenuItems().at(-1);
        assert.equal(quit.label, 'Quit Editor');
        quit.emit('activate');
        appName.setApp(null);
        quit.emit('activate');
        assert.equal(quits, 1);
        menu.toggle();
        assert.deepEqual([menu.isOpen, menu.actor.visible, state.activeMenu, state.grabs],
            [false, false, null, 1]);
    } finally {
        native.destroy();
        appName.destroy();
    }
});

for (const kind of ['missing', 'throwing', 'working']) {
    test(`native menu refreshes with a ${kind} blur factory`, () => {
        const {appName, native, requests} = setup();
        let calls = 0;
        const effect = {};
        const effects = {remove() {}};
        if (kind !== 'missing') {
            effects.new_native_dynamic_gaussian_blur_effect = () => {
                calls++;
                if (kind === 'throwing')
                    throw new Error('blur creation failed');
                return effect;
            };
        }
        globalThis.global.blur_my_shell = {_effects_manager: effects};
        const manager = createManager(settings);
        try {
            native.setItems(tree);
            const {menu} = state.buttons.get('test-native-0');
            menu.toggle();
            assert.equal(requests(), 1, 'native onOpen requests a fresh tree');
            assert.equal(calls, kind === 'missing' ? 0 : 1);
            assert.equal(menu.box.effect, kind === 'working' ? effect : undefined);
        } finally {
            manager.destroy();
            delete globalThis.global.blur_my_shell;
            native.destroy();
            appName.destroy();
        }
    });
}

await run();
