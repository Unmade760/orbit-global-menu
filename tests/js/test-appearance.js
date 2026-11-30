// Popup geometry and the app-name switch in appearance.js: where a popup
// sits under its title, which button hides, and the submenu well radius.
// The shell's classes are replaced by recording doubles. The BoxPointer
// placement formula is copied from gnome-shell's boxpointer.js (_reposition,
// the TOP side branch, identical in 48.8 and 51.0) so the tests can check
// where the first item's text lands.

import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {importWithStubs, EXT_DIR} from './lib/stubbed.js';

const MAIN_STUB = `
export const sessionMode = {connect: () => 1, disconnect() {}};
export const extensionManager = {connect: () => 1, disconnect() {}};
export const panel = {statusArea: {}};
export const layoutManager = {
    primaryIndex: 0,
    findIndexForActor: () => 0,
    getWorkAreaForMonitor: () => ({height: globalThis.gmTest.workAreaHeight}),
};
`;
const CLUTTER_STUB = `
export default {
    TextDirection: {LTR: 1, RTL: 2},
    OffscreenRedirect: {ALWAYS: 0, AUTOMATIC_FOR_OPACITY: 1},
    EVENT_PROPAGATE: false,
    KEY_Alt_L: 0xffe9, KEY_Alt_R: 0xffea, KEY_Control_L: 0xffe3, KEY_Control_R: 0xffe4,
    KEY_Shift_L: 0xffe1, KEY_Shift_R: 0xffe2, KEY_Super_L: 0xffeb, KEY_Super_R: 0xffec,
    ModifierType: {SHIFT_MASK: 1, CONTROL_MASK: 4, MOD1_MASK: 8, MOD4_MASK: 64},
};
`;
const ST_STUB = `
export default {
    Side: {TOP: 0, RIGHT: 1, BOTTOM: 2, LEFT: 3},
    ThemeContext: {get_for_stage: () => ({scale_factor: globalThis.gmTest.scale})},
};
`;

const decoder = new TextDecoder();
const readSource = name => decoder.decode(GLib.file_get_contents(`${EXT_DIR}/${name}`)[1]);

globalThis.gmTest = {scale: 1, workAreaHeight: 1000, warnings: []};
globalThis.global = {
    stage: Object.assign(fakeSignals(), {
        keyFocus: null,
        active: true,
        get_key_focus() {
            return this.keyFocus;
        },
        is_active() {
            return this.active;
        },
    }),
    display: fakeSignals(),
    get_pointer: () => [0, 0, globalThis.gmTest.mods ?? 0],
};

const {createManager, registerButton, onMenuOpened, onSearchOpened, onSearchClosed} = await importWithStubs('appearance.js', {
    resources: {
        'resource:///org/gnome/shell/ui/main.js': MAIN_STUB,
        'resource:///gm-test/Clutter.js': CLUTTER_STUB,
        'resource:///gm-test/St.js': ST_STUB,
    },
    locals: {
        'appearance.js': `const console = {warn: (...args) => globalThis.gmTest.warnings.push(args.join(' '))};\n` +
            readSource('appearance.js')
                .replace("'gi://Clutter'", "'resource:///gm-test/Clutter.js'")
                .replace("'gi://St'", "'resource:///gm-test/St.js'"),
    },
});

const LTR = 1, RTL = 2;

function fakeSignals() {
    const handlers = new Set();
    return {
        connectObject(...args) {
            const owner = args.pop();
            for (let i = 0; i < args.length; i += 2)
                handlers.add({signal: args[i], callback: args[i + 1], owner});
        },
        disconnectObject(owner) {
            for (const handler of handlers) {
                if (handler.owner === owner)
                    handlers.delete(handler);
            }
        },
        emit(signal, ...args) {
            for (const handler of [...handlers]) {
                if (handler.signal === signal && handlers.has(handler))
                    handler.callback(this, ...args);
            }
        },
        handlerCount: () => handlers.size,
    };
}

function fakeSettings(values = {}) {
    const v = {
        'blur-popups': false, 'popup-blur-sigma': 30, 'popup-blur-brightness': 1.0,
        'popup-opacity': 65, 'popup-corner-radius': 12, 'hide-popup-arrow': true,
        'button-spacing': 8, 'menu-font-size': 10, 'bold-app-name': true,
        'hide-workspace-indicator': false, 'hide-app-name': false, 'app-name-width': 0,
        'shortcut-labels': 'always', 'shortcut-hold-key': 'alt', ...values,
    };
    const handlers = new Map();
    let nextId = 1;
    return {
        values: v,
        get_boolean: k => v[k],
        get_int: k => v[k],
        get_double: k => v[k],
        get_string: k => v[k],
        set_int(key, value) {
            v[key] = value;
            for (const {signal, callback} of handlers.values()) {
                if (signal === `changed::${key}`)
                    callback();
            }
        },
        connect(signal, callback) {
            handlers.set(nextId, {signal, callback});
            return nextId++;
        },
        disconnect(id) {
            handlers.delete(id);
        },
    };
}

// A theme node reporting the same padding and border on both sides
function node({padding = 0, border = 0, lengths = {}} = {}) {
    return {
        get_padding: () => padding,
        get_border_width: () => border,
        get_length: name => lengths[name] ?? 0,
        get_background_color: () => ({red: 40, green: 40, blue: 40}),
    };
}

// An actor whose visible property emits notify::visible when it changes
function fakeContainer() {
    const handlers = new Map();
    let nextId = 1;
    let visible = true;
    return {
        get visible() {
            return visible;
        },
        set visible(value) {
            if (value === visible)
                return;
            visible = value;
            for (const fn of [...handlers.values()])
                fn();
        },
        connect(signal, fn) {
            assert.equal(signal, 'notify::visible');
            handlers.set(nextId, fn);
            return nextId++;
        },
        disconnect(id) {
            handlers.delete(id);
        },
        handlerCount: () => handlers.size,
    };
}

function fakeButton({appName = false, rtl = false, firstItem = true, nodes = {}} = {}) {
    const handlers = new Map();
    let nextId = 1;
    const sub = {
        has_style_class_name: () => false,
        get_children: () => [],
        menu: {
            actor: {
                style: undefined, set_style(s) {
                    this.style = s;
                },
            }, box: {get_children: () => []},
        },
    };
    const btn = {
        _globalMenuAppName: appName,
        container: fakeContainer(),
        rtl,
        style: undefined,
        sourceAlignments: [],
        handlers,
        sub,
        get_text_direction() {
            return this.rtl ? RTL : LTR;
        },
        set_style(s) {
            this.style = s;
        },
        setLabelStyle(style) {
            this.labelStyle = style;
        },
        get_theme_node: () => nodes.bar ?? node({border: 3, lengths: {'-natural-hpadding': 8}}),
        connect(signal, fn) {
            handlers.set(nextId, {signal, fn});
            return nextId++;
        },
        disconnect(id) {
            handlers.delete(id);
        },
        emit(signal) {
            for (const h of [...handlers.values()].filter(x => x.signal === signal))
                h.fn();
        },
        itemsMenu: {
            firstMenuItem: firstItem ? {get_theme_node: () => nodes.item ?? node({padding: 12})} : null,
            box: {get_children: () => [sub]},
        },
        menu: {
            ...fakeSignals(),
            isOpen: false,
            close() {
                this.isOpen = false;
                this.emit('open-state-changed', false);
            },
            setSourceAlignment(a) {
                btn.sourceAlignments.push(a);
            },
            actor: {
                margin_top: 0,
                margin_bottom: 0,
                style: undefined,
                classes: new Set(),
                keyHandlers: {},
                connect(signal, fn) {
                    this.keyHandlers[signal] = fn;
                    return 1;
                },
                set_style(s) {
                    this.style = s;
                },
                add_style_class_name(c) {
                    this.classes.add(c);
                },
                remove_style_class_name(c) {
                    this.classes.delete(c);
                },
                contains(actor) {
                    return actor === this || actor?.popup === this;
                },
                offscreenRedirect: undefined,
                set_offscreen_redirect(mode) {
                    this.offscreenRedirect = mode;
                },
                get_theme_node: () => nodes.actor ?? node(),
            },
            box: {
                style: undefined,
                effects: [],
                add_effect(e) {
                    this.effects.push(e);
                    e._actor = this;
                },
                remove_effect(e) {
                    this.effects = this.effects.filter(x => x !== e);
                    if (e._actor === this)
                        e._actor = null;
                },
                set_style(s) {
                    this.style = s;
                },
                get_stage: () => ({}),
                get_theme_node: () => nodes.box ?? node({padding: 6, border: 1}),
                get_children: () => [sub, ...(btn.items ?? [])],
            },
        },
    };
    return btn;
}

function fakeSearchBox() {
    return {
        style: undefined,
        effects: [],
        add_effect(e) {
            this.effects.push(e);
            e._actor = this;
        },
        remove_effect(e) {
            this.effects = this.effects.filter(x => x !== e);
            if (e._actor === this)
                e._actor = null;
        },
        set_style(s) {
            this.style = s;
        },
        get_stage: () => ({}),
        get_theme_node: () => node({padding: 6, border: 1}),
    };
}

function stubBmsNew() {
    return {
        _effects_manager: {
            new_native_dynamic_gaussian_blur_effect(params) {
                const effect = {
                    ...params,
                    _kind: 'gaussian',
                    _actor: null,
                    get_actor() {
                        return this._actor;
                    },
                };
                return effect;
            },
            remove(effect) {
                effect.get_actor()?.remove_effect(effect);
            },
        },
    };
}

function stubBmsOld() {
    return {
        _effects_manager: {
            new_dual_kawase_blur_effect(params) {
                const effect = {
                    ...params,
                    _kind: 'kawase',
                    _actor: null,
                    get_actor() {
                        return this._actor;
                    },
                };
                return effect;
            },
            remove(effect) {
                effect.get_actor()?.remove_effect(effect);
            },
        },
    };
}

function setup(values, btnParams) {
    const settings = fakeSettings(values);
    const manager = createManager(settings);
    const btn = fakeButton(btnParams);
    registerButton(btn);
    return {settings, manager, btn};
}

// Where BoxPointer puts the popup's left edge and where the first item's
// text then starts, for a title content box [left, left + width]. Mirrors
// _reposition for the arrow-on-top case with the menu's arrow alignment 0.0
// that PanelMenu.Button passes. Lengths are in scaled pixels.
function itemTextX(btn, {left, width, natWidth, scale, rtl, bodyInset}) {
    const match = /-arrow-border-radius: ([\d.]+)px/.exec(btn.menu.actor.style ?? '');
    const radius = (match ? Number(match[1]) : 0) * scale;
    const margin = 4 * radius;
    const sourceAlignment = btn.sourceAlignments.at(-1);
    const source = left + width * sourceAlignment;
    const alignment = rtl ? 1.0 : 0.0;
    const popupLeft = source - (margin / 2 + (natWidth - margin) * alignment);
    return rtl ? popupLeft + natWidth - bodyInset : popupLeft + bodyInset;
}

test('source alignment is the left edge in LTR', () => {
    const {manager, btn} = setup();
    assert.equal(btn.sourceAlignments.at(-1), 0.0);
    manager.destroy();
});

test('source alignment is the right edge in RTL', () => {
    const {manager, btn} = setup({}, {rtl: true});
    assert.equal(btn.sourceAlignments.at(-1), 1.0);
    manager.destroy();
});

test('a text direction change moves the source alignment', () => {
    const {manager, btn} = setup();
    btn.rtl = true;
    btn.emit('notify::text-direction');
    assert.equal(btn.sourceAlignments.at(-1), 1.0);
    btn.rtl = false;
    btn.emit('notify::text-direction');
    assert.equal(btn.sourceAlignments.at(-1), 0.0);
    manager.destroy();
});

test('applying twice connects one direction handler and revert removes it', () => {
    const {manager, btn} = setup();
    manager.applyAll();
    manager.applyAll();
    const count = () => [...btn.handlers.values()].filter(h => h.signal === 'notify::text-direction').length;
    assert.equal(count(), 1);
    manager.destroy();
    assert.equal(count(), 0);
    const before = btn.sourceAlignments.length;
    btn.emit('notify::text-direction');
    assert.equal(btn.sourceAlignments.length, before, 'handler ran after revert');
});

test('hide-app-name hides only the app-name button container', () => {
    const settings = fakeSettings({'hide-app-name': true});
    const manager = createManager(settings);
    const app = fakeButton({appName: true});
    const menu = fakeButton();
    registerButton(app);
    registerButton(menu);
    assert.equal(app.container.visible, false);
    assert.equal(menu.container.visible, true);
    settings.values['hide-app-name'] = false;
    manager.applyAll();
    assert.equal(app.container.visible, true);
    settings.values['hide-app-name'] = true;
    manager.applyAll();
    manager.destroy();
    assert.equal(app.container.visible, true, 'disable restores the button');
});

test('a hidden app-name button stays hidden when the panel shows its container', () => {
    const {manager, btn} = setup({'hide-app-name': true}, {appName: true});
    assert.equal(btn.container.visible, false);
    // Panel.addToStatusArea() calls container.show() once the button is added
    btn.container.visible = true;
    assert.equal(btn.container.visible, false, 'shown by the panel');
    manager.destroy();
    assert.equal(btn.container.visible, true, 'disable restores the button');
    assert.equal(btn.container.handlerCount(), 0);
});

test('turning hide-app-name off lets the panel show the container', () => {
    const {settings, manager, btn} = setup({'hide-app-name': true}, {appName: true});
    settings.values['hide-app-name'] = false;
    manager.applyAll();
    assert.equal(btn.container.visible, true);
    btn.container.visible = false;
    btn.container.visible = true;
    assert.equal(btn.container.visible, true);
    manager.destroy();
});

test('a visible app-name button is left alone', () => {
    const {manager, btn} = setup({'hide-app-name': false}, {appName: true});
    btn.container.visible = false;
    manager.destroy();
    assert.equal(btn.container.visible, false, 'hidden by someone else, not restored');
});

test('the saved app-name width sets a fixed preferred size for that label alone', () => {
    const {manager, btn} = setup({'app-name-width': 144}, {appName: true});
    const menu = fakeButton();
    registerButton(menu);
    assert.equal(btn.labelStyle, 'width: 144px; min-width: 0; max-width: 144px;');
    assert.equal(menu.labelStyle, undefined);
    manager.destroy();
    assert.equal(btn.labelStyle, null);
    assert.equal(menu.labelStyle, undefined);
});

test('the app-name width updates live and zero restores natural sizing', () => {
    const {manager, btn, settings} = setup({}, {appName: true});
    assert.equal(btn.labelStyle, null);
    settings.set_int('app-name-width', 1);
    assert.equal(btn.labelStyle, 'width: 1px; min-width: 0; max-width: 1px;');
    settings.set_int('app-name-width', 240);
    assert.equal(btn.labelStyle, 'width: 240px; min-width: 0; max-width: 240px;');
    settings.set_int('app-name-width', 0);
    assert.equal(btn.labelStyle, null);
    manager.destroy();
});

for (const scale of [1, 2]) {
    test(`first item text lines up with the title text at scale ${scale}, LTR`, () => {
        globalThis.gmTest.scale = scale;
        const nodes = {
            bar: node({border: 3 * scale, lengths: {'-natural-hpadding': 8 * scale}}),
            box: node({padding: 6 * scale, border: scale}),
            item: node({padding: 12 * scale}),
        };
        const {manager, btn} = setup({}, {nodes});
        onMenuOpened(btn);
        const left = 100 * scale, width = 40 * scale;
        // The source content box starts after the 3 px border, the text 8 px in
        const titleText = left + 8 * scale;
        const text = itemTextX(btn, {
            left: left + 3 * scale, width, natWidth: 200 * scale, scale, rtl: false,
            bodyInset: 19 * scale,
        });
        assert.ok(Math.abs(text - titleText) <= 1, `item text at ${text}, title text at ${titleText}`);
        manager.destroy();
        globalThis.gmTest.scale = 1;
    });
}

test('first item text lines up with the title text, RTL mirrored', () => {
    const {manager, btn} = setup({}, {rtl: true});
    onMenuOpened(btn);
    // Title content box [103, 143] in a button [100, 146]; text ends 8 px in
    const titleTextRight = 146 - 8;
    const textRight = itemTextX(btn, {
        left: 103, width: 40, natWidth: 200, scale: 1, rtl: true, bodyInset: 19,
    });
    assert.ok(Math.abs(textRight - titleTextRight) <= 1, `item text at ${textRight}, title text at ${titleTextRight}`);
    manager.destroy();
});

test('no shift when the item inset is not larger than the title inset', () => {
    const nodes = {bar: node({border: 0, lengths: {'-natural-hpadding': 30}})};
    const {manager, btn} = setup({}, {nodes});
    onMenuOpened(btn);
    assert.equal(btn.menu.actor.style, 'max-height: 1000px;');
    manager.destroy();
});

test('the shell height cap survives the shift, in CSS pixels on the button\'s monitor', () => {
    globalThis.gmTest.scale = 2;
    globalThis.gmTest.workAreaHeight = 1200;
    const {manager, btn} = setup();
    btn.menu.actor.margin_top = 4;
    btn.menu.actor.margin_bottom = 8;
    onMenuOpened(btn);
    assert.ok(btn.menu.actor.style.startsWith('max-height: 594px;'), btn.menu.actor.style);
    assert.ok(/-arrow-border-radius/.test(btn.menu.actor.style), btn.menu.actor.style);
    manager.destroy();
    globalThis.gmTest.scale = 1;
    globalThis.gmTest.workAreaHeight = 1000;
});

test('the popup colour follows the theme when it changes between opens', () => {
    const {manager, btn} = setup({'popup-opacity': 100});
    let themeBg = {red: 40, green: 40, blue: 40};
    const box = btn.menu.box;
    box.get_theme_node = () => ({
        ...node({padding: 6, border: 1}),
        get_background_color: () => /background-color/.test(box.style ?? '') ? {red: 1, green: 2, blue: 3} : themeBg,
    });
    onMenuOpened(btn);
    assert.ok(box.style.includes('rgba(40, 40, 40, 1.00)'), box.style);
    themeBg = {red: 245, green: 245, blue: 245};
    onMenuOpened(btn);
    assert.ok(box.style.includes('rgba(245, 245, 245, 1.00)'), box.style);
    manager.destroy();
});

test('at opacity 0 the popup background writes alpha 0.00', () => {
    const {manager, btn} = setup({'popup-opacity': 0});
    const box = btn.menu.box;
    box.get_theme_node = () => ({
        ...node({padding: 6, border: 1}),
        get_background_color: () => /background-color/.test(box.style ?? '') ? {red: 1, green: 2, blue: 3} : {red: 40, green: 40, blue: 40},
    });
    onMenuOpened(btn);
    assert.ok(box.style.includes('rgba(40, 40, 40, 0.00)'), box.style);
    manager.destroy();
});

test('an empty menu gets no shift', () => {
    const {manager, btn} = setup({}, {firstItem: false});
    onMenuOpened(btn);
    assert.ok(!btn.menu.actor.style);
    manager.destroy();
});

test('the shift is cleared on revert', () => {
    const {manager, btn} = setup();
    onMenuOpened(btn);
    assert.ok(btn.menu.actor.style !== null);
    manager.destroy();
    assert.equal(btn.menu.actor.style, null);
});

test('submenu well radius is the popup radius minus padding and border', () => {
    const {manager, btn} = setup({'popup-corner-radius': 12});
    onMenuOpened(btn);
    assert.equal(btn.sub.menu.actor.style, 'border-radius: 0 0 5px 5px;');
    manager.destroy();
    assert.equal(btn.sub.menu.actor.style, null);
});

test('submenu well radius never goes below 0', () => {
    const {manager, btn} = setup({'popup-corner-radius': 4});
    onMenuOpened(btn);
    assert.equal(btn.sub.menu.actor.style, 'border-radius: 0 0 0px 0px;');
    manager.destroy();
});

test('hide-popup-arrow defaults to true in the schema', () => {
    const xml = readSource('schemas/org.gnome.shell.extensions.global-menu.gschema.xml');
    const key = /<key type="b" name="hide-popup-arrow">\s*<default>(\w+)<\/default>/.exec(xml);
    assert.equal(key?.[1], 'true');
});

test('hide-app-name is a boolean off by default in the schema', () => {
    const xml = readSource('schemas/org.gnome.shell.extensions.global-menu.gschema.xml');
    const key = /<key type="b" name="hide-app-name">\s*<default>(\w+)<\/default>/.exec(xml);
    assert.equal(key?.[1], 'false');
});

test('app-name-width is an integer with natural sizing as the schema default', () => {
    const xml = readSource('schemas/org.gnome.shell.extensions.global-menu.gschema.xml');
    const key = /<key type="i" name="app-name-width">\s*<range min="0" max="240"\/>\s*<default>(\d+)<\/default>/.exec(xml);
    assert.equal(key?.[1], '0');
});

test('popup-opacity allows down to 0 in the schema', () => {
    const xml = readSource('schemas/org.gnome.shell.extensions.global-menu.gschema.xml');
    const key = /<key type="i" name="popup-opacity">\s*<range min="(\d+)" max="100"\/>/.exec(xml);
    assert.equal(key?.[1], '0');
});

test('popup-opacity spin row lower bound is 0 in appearance page', () => {
    const src = readSource('prefsPages/appearancePage.js');
    const match = /key:\s*'popup-opacity',\s*lower:\s*(\d+)/.exec(src);
    assert.equal(match?.[1], '0');
});

// An accel label inside a menu item, as menuBarButton.js adds it
function accelItem() {
    const label = {visible: true, has_style_class_name: c => c === 'global-menu-accel', get_children: () => []};
    return {label, has_style_class_name: () => false, get_children: () => [label]};
}

function keyEvent(btn, signal, keyval) {
    btn.menu.actor.keyHandlers[signal](null, {get_key_symbol: () => keyval});
}

test('shortcut labels: always shown, never hidden', () => {
    const {settings, manager, btn} = setup({'shortcut-labels': 'always'});
    btn.items = [accelItem()];
    onMenuOpened(btn);
    assert.equal(btn.items[0].label.visible, true);
    assert.ok(!btn.menu.actor.classes.has('global-menu-accels-held'));
    settings.values['shortcut-labels'] = 'never';
    onMenuOpened(btn);
    assert.equal(btn.items[0].label.visible, false);
    manager.destroy();
});

test('shortcut labels: hold mode reveals them while the chosen key is down', () => {
    globalThis.gmTest.mods = 0;
    const {manager, btn} = setup({'shortcut-labels': 'hold', 'shortcut-hold-key': 'ctrl'});
    btn.items = [accelItem()];
    btn.menu.isOpen = true;
    onMenuOpened(btn);
    assert.ok(btn.menu.actor.classes.has('global-menu-accels-held'), 'held back on open');
    keyEvent(btn, 'key-press-event', 0xffe9);
    assert.ok(btn.menu.actor.classes.has('global-menu-accels-held'), 'Alt is not the chosen key');
    keyEvent(btn, 'key-press-event', 0xffe3);
    assert.ok(!btn.menu.actor.classes.has('global-menu-accels-held'), 'Ctrl reveals');
    keyEvent(btn, 'key-release-event', 0xffe3);
    assert.ok(btn.menu.actor.classes.has('global-menu-accels-held'), 'release hides again');
    manager.destroy();
});

test('shortcut labels: a key already down when the menu opens shows them', () => {
    globalThis.gmTest.mods = 8;
    const {manager, btn} = setup({'shortcut-labels': 'hold', 'shortcut-hold-key': 'alt'});
    try {
        btn.items = [accelItem()];
        onMenuOpened(btn);
        assert.ok(!btn.menu.actor.classes.has('global-menu-accels-held'));
    } finally {
        manager.destroy();
        globalThis.gmTest.mods = 0;
    }
});

test('shortcut labels: hold mode stays active until both sides of the key are released', () => {
    globalThis.gmTest.mods = 0;
    const cases = [
        {name: 'ctrl', left: 0xffe3, right: 0xffe4},
        {name: 'alt', left: 0xffe9, right: 0xffea},
        {name: 'shift', left: 0xffe1, right: 0xffe2},
        {name: 'super', left: 0xffeb, right: 0xffec},
    ];
    for (const {name, left, right} of cases) {
        const {manager, btn} = setup({'shortcut-labels': 'hold', 'shortcut-hold-key': name});
        btn.items = [accelItem()];
        btn.menu.isOpen = true;
        onMenuOpened(btn);
        assert.ok(btn.menu.actor.classes.has('global-menu-accels-held'), `${name} held back on open`);
        keyEvent(btn, 'key-press-event', left);
        assert.ok(!btn.menu.actor.classes.has('global-menu-accels-held'), `${name} left reveals`);
        keyEvent(btn, 'key-press-event', right);
        assert.ok(!btn.menu.actor.classes.has('global-menu-accels-held'), `${name} both pressed`);
        keyEvent(btn, 'key-release-event', left);
        assert.ok(!btn.menu.actor.classes.has('global-menu-accels-held'), `${name} right still holds labels`);
        keyEvent(btn, 'key-release-event', right);
        assert.ok(btn.menu.actor.classes.has('global-menu-accels-held'), `${name} releasing both hides again`);
        manager.destroy();
    }
});

function openWithCtrlHeld() {
    globalThis.gmTest.mods = 0;
    const {manager, btn} = setup({'shortcut-labels': 'hold', 'shortcut-hold-key': 'ctrl'});
    const actor = btn.menu.actor;
    const stage = globalThis.global.stage;
    stage.keyFocus = actor;
    btn.items = [accelItem()];
    btn.menu.isOpen = true;
    onMenuOpened(btn);
    keyEvent(btn, 'key-press-event', 0xffe3);
    keyEvent(btn, 'key-press-event', 0xffe4);
    return {manager, btn, actor, stage, hidden: () => actor.classes.has('global-menu-accels-held')};
}

test('shortcut labels clear tracked keys when the popup closes with a key held', () => {
    const {manager, btn, stage} = openWithCtrlHeld();
    try {
        assert.equal(manager._heldKeys.size, 2);
        globalThis.gmTest.mods = 4;
        btn.menu.close();
        assert.equal(manager._heldKeys.size, 0, 'close clears keys immediately');
        assert.equal(btn.menu.handlerCount(), 0);
        assert.equal(stage.handlerCount(), 0);
    } finally {
        manager.destroy();
        globalThis.gmTest.mods = 0;
    }
});

for (const focus of ['popup', 'stage', 'window']) {
    test(`shortcut labels clear missed releases on ${focus} focus loss`, () => {
        const {manager, btn, stage, hidden} = openWithCtrlHeld();
        try {
            assert.equal(hidden(), false);
            if (focus === 'window') {
                globalThis.global.display.emit('notify::focus-window');
            } else if (focus === 'stage') {
                stage.active = false;
                stage.emit('deactivate');
            } else {
                stage.keyFocus = null;
                stage.emit('notify::key-focus');
            }
            assert.equal(btn.menu.isOpen, true);
            assert.equal(hidden(), true, 'aggregate state shows both sides already up');
            assert.equal(manager._heldKeys.size, 0);
        } finally {
            manager.destroy();
            stage.active = true;
        }
    });
}

test('shortcut labels keep showing until the last key is released outside the popup', async () => {
    const {manager, stage, actor, hidden} = openWithCtrlHeld();
    try {
        stage.keyFocus = {popup: actor};
        stage.emit('notify::key-focus');
        assert.equal(manager._heldKeys.size, 2, 'movement within the popup preserves tracked keys');

        globalThis.gmTest.mods = 4;
        stage.keyFocus = {};
        stage.emit('notify::key-focus');
        assert.equal(hidden(), false, 'aggregate state shows a key is still down');

        globalThis.gmTest.mods = 0;
        await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
        assert.equal(hidden(), true, 'last release never reached the popup');
        assert.equal(manager._heldKeys.size, 0);
    } finally {
        manager.destroy();
        globalThis.gmTest.mods = 0;
    }
});

test('shortcut labels hide once the mask clears after a release it still reported', async () => {
    const {manager, btn, hidden} = openWithCtrlHeld();
    try {
        keyEvent(btn, 'key-release-event', 0xffe3);
        globalThis.gmTest.mods = 4;
        keyEvent(btn, 'key-release-event', 0xffe4);
        assert.equal(hidden(), false, 'mask still reports ctrl at release time');
        globalThis.gmTest.mods = 0;
        await new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        }));
        assert.equal(hidden(), true, 'both sides up hides labels');
    } finally {
        manager.destroy();
        globalThis.gmTest.mods = 0;
    }
});

test('shortcut labels clear tracked keys and focus handlers on disable', () => {
    const {manager, btn, stage} = openWithCtrlHeld();
    assert.equal(manager._heldKeys.size, 2);
    manager.destroy();
    assert.equal(manager._heldKeys.size, 0);
    assert.equal(btn.menu.handlerCount(), 0);
    assert.equal(stage.handlerCount(), 0);
    assert.equal(globalThis.global.display.handlerCount(), 0);
});

test('blur attaches to menu popup with the new bms api', () => {
    const orig = globalThis.global.blur_my_shell;
    globalThis.global.blur_my_shell = stubBmsNew();
    const {settings, manager, btn} = setup({
        'blur-popups': true,
        'popup-blur-sigma': 25,
        'popup-blur-brightness': 0.85,
        'popup-corner-radius': 14,
    });
    try {
        btn.menu.isOpen = true;
        onMenuOpened(btn);
        assert.equal(btn.menu.box.effects.length, 1);
        assert.equal(btn.menu.box.effects[0]._kind, 'gaussian');
        assert.equal(btn.menu.box.effects[0].unscaled_radius, 50);
        assert.equal(btn.menu.box.effects[0].brightness, 0.85);
        assert.equal(btn.menu.box.effects[0].corner_radius, 14);
        assert.equal(btn.menu.actor.offscreenRedirect, 1);

        settings.set_int('popup-blur-sigma', 30);
        assert.equal(btn.menu.box.effects[0].unscaled_radius, 60);

        settings.values['blur-popups'] = false;
        manager.applyAll();
        assert.equal(btn.menu.box.effects.length, 0);
        assert.equal(btn.menu.actor.offscreenRedirect, 0);
    } finally {
        manager.destroy();
        globalThis.global.blur_my_shell = orig;
    }
});

test('blur attaches to menu popup with the old bms api', () => {
    const orig = globalThis.global.blur_my_shell;
    globalThis.global.blur_my_shell = stubBmsOld();
    const {settings, manager, btn} = setup({
        'blur-popups': true,
        'popup-blur-sigma': 20,
        'popup-blur-brightness': 0.9,
        'popup-corner-radius': 10,
    });
    try {
        btn.menu.isOpen = true;
        onMenuOpened(btn);
        assert.equal(btn.menu.box.effects.length, 1);
        assert.equal(btn.menu.box.effects[0]._kind, 'kawase');
        assert.equal(btn.menu.box.effects[0].unscaled_radius, 40);
        assert.equal(btn.menu.box.effects[0].brightness, 0.9);
        assert.equal(btn.menu.box.effects[0].corner_radius, 10);
        assert.equal(btn.menu.actor.offscreenRedirect, 1);

        settings.set_int('popup-blur-sigma', 22);
        assert.equal(btn.menu.box.effects[0].unscaled_radius, 44);

        settings.values['blur-popups'] = false;
        manager.applyAll();
        assert.equal(btn.menu.box.effects.length, 0);
        assert.equal(btn.menu.actor.offscreenRedirect, 0);
    } finally {
        manager.destroy();
        globalThis.global.blur_my_shell = orig;
    }
});

test('blur attaches to search popup with both old and new apis', () => {
    const orig = globalThis.global.blur_my_shell;
    const settings = fakeSettings({
        'blur-popups': true,
        'popup-blur-sigma': 15,
        'popup-blur-brightness': 1.0,
        'popup-corner-radius': 12,
    });
    const manager = createManager(settings);
    const box = fakeSearchBox();
    try {
        globalThis.global.blur_my_shell = stubBmsNew();
        onSearchOpened(box, '');
        assert.equal(box.effects.length, 1);
        assert.equal(box.effects[0]._kind, 'gaussian');
        assert.equal(box.effects[0].unscaled_radius, 30);
        onSearchClosed(box);
        assert.equal(box.effects.length, 0);

        globalThis.global.blur_my_shell = stubBmsOld();
        onSearchOpened(box, '');
        assert.equal(box.effects.length, 1);
        assert.equal(box.effects[0]._kind, 'kawase');
        assert.equal(box.effects[0].unscaled_radius, 30);
        onSearchClosed(box);
        assert.equal(box.effects.length, 0);
    } finally {
        manager.destroy();
        globalThis.global.blur_my_shell = orig;
    }
});

test('blur with neither api does nothing and logs nothing', () => {
    const orig = globalThis.global.blur_my_shell;
    globalThis.gmTest.warnings = [];

    const {manager, btn} = setup({
        'blur-popups': true,
        'popup-blur-sigma': 20,
    });
    const searchBox = fakeSearchBox();

    try {
        globalThis.global.blur_my_shell = {_effects_manager: {}};
        btn.menu.isOpen = true;
        onMenuOpened(btn);
        onSearchOpened(searchBox, '');
        assert.equal(btn.menu.box.effects.length, 0);
        assert.equal(searchBox.effects.length, 0);
        assert.equal(globalThis.gmTest.warnings.length, 0);

        globalThis.global.blur_my_shell = null;
        manager.applyBlur(btn);
        assert.equal(btn.menu.box.effects.length, 0);
        assert.equal(globalThis.gmTest.warnings.length, 0);
    } finally {
        manager.destroy();
        globalThis.global.blur_my_shell = orig;
    }
});

await run();
