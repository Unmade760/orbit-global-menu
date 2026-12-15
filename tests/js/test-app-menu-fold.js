// fold the app named menu into the app name button for issue 27

import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {importWithStubs, EXT_DIR} from './lib/stubbed.js';

const {labelKey, stripMnemonic} = await import(`file://${EXT_DIR}/menuLabels.js`);
const {partitionAppMenu, joinSections} = await import(`file://${EXT_DIR}/appMenuPartition.js`);

const POPUP_MENU_STUB = 'export const Ornament = {NONE: 0, DOT: 1, CHECK: 2, HIDDEN: 3, NO_DOT: 4};\n';
const MENU_BAR_BUTTON_STUB = `
export class MenuBarButton {
    constructor(label, params = {}) {
        this.label = label;
        this.params = params;
        this.items = null;
        this.destroyed = false;
        this.visible = true;
        this.menu = {isOpen: false, close() {}};
        this.itemsMenu = {_getMenuItems: () => []};
        globalThis.gmTest.buttons.push(this);
    }
    setItems(items) { this.items = items; }
    setLabel(label) { this.label = label; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this.destroyed = true; }
}
`;
const PANEL_BAR_STUB = `
export function addBarButton(id, button) {
    globalThis.gmTest.added.push({id, label: button.label});
}
`;
const KEY_SYNTH_STUB = `
export function sendShortcutAfterMenu(shortcut, canActivate) {
    globalThis.gmTest.sends.push({shortcut, canActivate});
}

export function activateActionAfterMenu(action, target, shortcut, canActivate) {
    globalThis.gmTest.sends.push({action, target, shortcut, canActivate});
}
`;
const stubs = {
    resources: {'resource:///org/gnome/shell/ui/popupMenu.js': POPUP_MENU_STUB},
    locals: {'menuBarButton.js': MENU_BAR_BUTTON_STUB, 'panelBar.js': PANEL_BAR_STUB, 'keySynth.js': KEY_SYNTH_STUB},
};
const {NativeMenu} = await importWithStubs('nativeMenu.js', stubs);
const {ShortcutMenu} = await importWithStubs('shortcutMenu.js', stubs);
const {buildIndex, search} = await import(`file://${EXT_DIR}/searchIndex.js`);

function reset() {
    globalThis.gmTest = {buttons: [], added: [], sends: []};
    return globalThis.gmTest;
}

const plain = specs => JSON.parse(JSON.stringify(specs, (k, v) => typeof v === 'function' ? `fn:${k}` : v));
const idle = () => new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

function makeProxy() {
    const calls = [];
    return {
        calls,
        RequestMenuTree: () => calls.push(['RequestMenuTree']),
        ActivateMenuItem: key => calls.push(['ActivateMenuItem', key]),
    };
}

function makeAppButton() {
    const handlers = [];
    return {
        handlers,
        itemsMenu: {_getMenuItems: () => []},
        menu: {
            isOpen: false,
            connect: (signal, fn) => handlers.push(fn),
            disconnect: id => {
                handlers[id - 1] = null;
            },
        },
        close() {
            this.menu.isOpen = false;
            handlers.forEach(fn => fn?.(this.menu, false));
        },
    };
}

function renderItems(specs) {
    const items = specs.map(spec => ({
        ...spec,
        _globalMenuKey: spec.key,
        menu: spec.children ? renderItems(spec.children) : null,
        setSensitive(enabled) { this.enabled = enabled; },
        setOrnament(ornament) { this.ornament = ornament; },
    }));
    return {_getMenuItems: () => items};
}

const byLabel = (menus, label) => menus.find(m => m.label === label);
const partition = (menus, name) => partitionAppMenu(menus, name, m => m.label, m => m.children);

test('labelKey trims, normalises to nfc and ignores case', () => {
    assert.equal(labelKey('  Vesktop '), labelKey('vESKTOP'));
    assert.equal(labelKey('Café'), labelKey('Café'));
    assert.equal(labelKey(null), '');
});

test('labelKey folds Unicode expansions and preserves literal underscores', () => {
    assert.equal(labelKey('Straße'), labelKey('STRASSE'));
    assert.equal(labelKey('Straße_Σ'), labelKey('STRASSE_ς'));
    assert.ok(labelKey('Straße_Σ') !== labelKey('STRASSEΣ'));
    const menus = [{label: 'STRASSE', children: [{label: 'Open'}]}];
    assert.equal(partition(menus, 'Straße').folded, menus[0]);
});

test('mnemonic and literal underscores', () => {
    assert.equal(stripMnemonic('_Vesktop'), 'Vesktop');
    assert.equal(stripMnemonic('My__App'), 'My_App');
    assert.equal(labelKey(stripMnemonic('My__App')), labelKey('My_App'));
    assert.ok(labelKey('My__App') !== labelKey('My_App'), 'mapping labels keep their underscores');
});

test('one matching nonempty submenu is folded, the rest keep their order', () => {
    const menus = [{label: 'Vesktop', children: [{label: 'Relaunch'}]}, {label: 'File', children: [{}]}, {label: 'Help', children: [{}]}];
    const {folded, kept} = partition(menus, 'vesktop');
    assert.equal(folded, menus[0]);
    assert.deepEqual(kept.map(m => m.label), ['File', 'Help']);
});

test('no fold for an ambiguous match, a leaf, an empty submenu, a substring or no name', () => {
    const two = [{label: 'Vesktop', children: [{}]}, {label: 'VESKTOP', children: [{}]}];
    const cases = [
        [two, 'Vesktop'],
        [[{label: 'Vesktop', key: 'v'}], 'Vesktop'],
        [[{label: 'Vesktop', children: []}], 'Vesktop'],
        [[{label: 'Vesktop', children: [{separator: true}, {separator: true}]}], 'Vesktop'],
        [[{label: 'Vesktop Tools', children: [{}]}], 'Vesktop'],
        [[{label: 'Vesktop', children: [{}]}], null],
        [[{label: '', children: [{}]}], '  '],
    ];
    for (const [menus, name] of cases) {
        const {folded, kept} = partition(menus, name);
        assert.equal(folded, null, JSON.stringify(menus));
        assert.equal(kept, menus);
    }
});

test('joinSections puts one separator between nonempty sections', () => {
    assert.deepEqual(joinSections([[{label: 'a'}], [], [{label: 'b'}, {label: 'c'}]]),
        [{label: 'a'}, {separator: true}, {label: 'b'}, {label: 'c'}]);
    assert.deepEqual(joinSections([[], []]), []);
});

test('joinSections trims boundary separators and preserves separators within sections', () => {
    const separator = {separator: true};
    const a = {label: 'a'};
    const b = {label: 'b'};
    const c = {label: 'c'};
    assert.deepEqual(joinSections([[separator, a, separator, b, separator],
        [separator, separator], [separator, c, separator]]), [a, separator, b, separator, c]);
});

const TREE = [
    {label: 'Application', key: 'app', appMenu: true, children: [{label: 'About', key: 'app  »  About', enabled: true}]},
    {
        label: '_Vesktop', key: 'Vesktop', children: [
            {label: '_Relaunch', key: 'Vesktop  »  Relaunch', enabled: true, accel: '<Ctrl><Shift>r'},
            {label: 'Off', key: 'Vesktop  »  Off', enabled: false},
            {label: 'Tray', key: 'Vesktop  »  Tray', toggleType: 'checkmark', toggleState: true},
            {label: 'More', key: 'Vesktop  »  More', children: [{label: 'Deep', key: 'Vesktop  »  More  »  Deep'}]},
        ],
    },
    {label: '_File', key: 'File', children: [{label: '_New', key: 'File  »  New'}]},
];

test('NativeMenu: gtk app menu section then the folded menu, keys and states unchanged', () => {
    const rec = reset();
    const proxy = makeProxy();
    const native = new NativeMenu(proxy, 'uuid', () => {});
    native.setItems(TREE, 'Vesktop');
    assert.deepEqual(rec.added.map(a => a.label), ['File']);
    const specs = native.appMenuSource()();
    assert.deepEqual(plain(specs), [
        {label: 'About', enabled: true, key: 'app  »  About', onActivate: 'fn:onActivate'},
        {separator: true},
        {label: 'Relaunch', enabled: true, key: 'Vesktop  »  Relaunch', accel: '<Ctrl><Shift>r', onActivate: 'fn:onActivate'},
        {label: 'Off', enabled: false, key: 'Vesktop  »  Off', onActivate: 'fn:onActivate'},
        {label: 'Tray', enabled: true, key: 'Vesktop  »  Tray', ornament: 2, onActivate: 'fn:onActivate'},
        {label: 'More', enabled: true, key: 'Vesktop  »  More', children: [
            {label: 'Deep', enabled: true, key: 'Vesktop  »  More  »  Deep', onActivate: 'fn:onActivate'},
        ]},
    ]);
    specs[2].onActivate();
    specs[5].children[0].onActivate();
    assert.deepEqual(proxy.calls, [['ActivateMenuItem', 'Vesktop  »  Relaunch'], ['ActivateMenuItem', 'Vesktop  »  More  »  Deep']]);
});

test('NativeMenu: no fold name keeps the menu on the bar, a new name rebuilds the same tree', () => {
    const rec = reset();
    const native = new NativeMenu(makeProxy(), 'uuid', () => {});
    native.setItems(TREE);
    assert.deepEqual(rec.added.map(a => a.label), ['Vesktop', 'File']);
    assert.deepEqual(native.appMenuSource()().map(s => s.label), ['About']);
    native.setItems(TREE, 'Vesktop');
    assert.deepEqual(rec.buttons.filter(b => !b.destroyed).map(b => b.label), ['File']);
    assert.ok(byLabel(native.appMenuSource()(), 'Relaunch'));
});

test('NativeMenu: a folded menu alone still feeds the name button', () => {
    reset();
    const native = new NativeMenu(makeProxy(), 'uuid', () => {});
    native.setItems([TREE[1]], 'Vesktop');
    assert.ok(!native.hasMenus());
    assert.deepEqual(native.appMenuSource()().map(s => s.label), ['Relaunch', 'Off', 'Tray', 'More']);
});

test('NativeMenu: an open name menu defers the rebuild and closing it drops stale commands', async () => {
    reset();
    const sources = [];
    const proxy = makeProxy();
    const native = new NativeMenu(proxy, 'uuid', () => sources.push(native.appMenuSource()));
    const appButton = makeAppButton();
    native.trackAppButton(appButton);
    native.setItems(TREE, 'Vesktop');
    appButton.itemsMenu = renderItems([...native.appMenuSource()(), {label: 'Quit', enabled: true}]);
    const items = appButton.itemsMenu._getMenuItems();
    const relaunch = byLabel(items, 'Relaunch');
    const more = byLabel(items, 'More');
    const [deep] = more.menu._getMenuItems();
    appButton.menu.isOpen = true;
    native.setItems([TREE[2]], 'Vesktop');
    assert.equal(sources.length, 1, 'no rebuild while the name menu is open');
    assert.equal(relaunch.enabled, false);
    assert.equal(more.enabled, false);
    assert.equal(deep.enabled, false);
    assert.equal(byLabel(items, 'Quit').enabled, true);
    relaunch.onActivate();
    deep.onActivate();
    assert.deepEqual(proxy.calls, []);
    appButton.close();
    await idle();
    assert.equal(sources.at(-1), null);
    native.destroy();
    assert.deepEqual(appButton.handlers, [null], 'close handler disconnected');
});

test('NativeMenu: a disabled folded parent controls every descendant during live updates', () => {
    reset();
    const proxy = makeProxy();
    const native = new NativeMenu(proxy, 'uuid');
    const appButton = makeAppButton();
    const disabled = [TREE[0], {...TREE[1], enabled: false}, TREE[2]];
    native.trackAppButton(appButton);
    native.setItems(disabled, 'Vesktop');
    appButton.itemsMenu = renderItems(native.appMenuSource()());
    const items = appButton.itemsMenu._getMenuItems();
    const relaunch = byLabel(items, 'Relaunch');
    const [deep] = byLabel(items, 'More').menu._getMenuItems();
    assert.equal(relaunch.enabled, false);
    assert.equal(deep.enabled, false);
    assert.equal(byLabel(items, 'About').enabled, true);
    relaunch.onActivate();
    deep.onActivate();
    assert.deepEqual(proxy.calls, []);
    appButton.menu.isOpen = true;
    native.setItems(TREE, 'Vesktop');
    assert.equal(relaunch.enabled, true);
    assert.equal(deep.enabled, true);
    assert.equal(byLabel(items, 'Off').enabled, false);
    deep.onActivate();
    native.setItems(disabled, 'Vesktop');
    assert.equal(relaunch.enabled, false);
    assert.equal(deep.enabled, false);
    deep.onActivate();
    assert.deepEqual(proxy.calls, [['ActivateMenuItem', deep.key]]);
    native.destroy();
});

test('NativeMenu: a new window or provider invalidates old callbacks even when keys are reused', () => {
    reset();
    const proxy = makeProxy();
    const native = new NativeMenu(proxy, 'uuid');
    native.setItems(TREE, 'Vesktop');
    const old = byLabel(native.appMenuSource()(), 'Relaunch');
    native.invalidate();
    native.setItems(TREE, 'Vesktop');
    const current = byLabel(native.appMenuSource()(), 'Relaunch');
    old.onActivate();
    current.onActivate();
    native.clear();
    current.onActivate();
    assert.deepEqual(proxy.calls, [['ActivateMenuItem', current.key]]);
});

const MAPPING = {
    app: 'vesktop',
    menus: [
        {label: 'Vesktop', items: [{label: 'Relaunch', shortcut: '<Ctrl><Shift>R'}, {label: 'Sub', items: [{label: 'Inner', action: 'x'}]}]},
        {label: 'File', items: [{label: 'Save', shortcut: '<Ctrl>S'}]},
    ],
};

test('ShortcutMenu: folds the app-named menu with its own activation callbacks', () => {
    const rec = reset();
    let changes = 0;
    const menu = new ShortcutMenu('uuid', () => changes++);
    menu.setMapping(MAPPING, 'Vesktop');
    assert.deepEqual(rec.added.map(a => a.label), ['File']);
    assert.deepEqual(plain(menu.appMenuSource()()), [
        {label: 'Relaunch', accel: '<Ctrl><Shift>R', onActivate: 'fn:onActivate'},
        {label: 'Sub', children: [{label: 'Inner', onActivate: 'fn:onActivate'}]},
    ]);
    assert.ok(changes > 0);
    menu.setMapping(MAPPING, null);
    assert.equal(menu.appMenuSource(), null);
    assert.deepEqual(rec.buttons.filter(b => !b.destroyed).map(b => b.label), ['Vesktop', 'File']);
    menu.clear();
    assert.equal(menu.appMenuSource(), null);
});

test('ShortcutMenu: the shipped vesktop mapping folds Relaunch', () => {
    reset();
    const [, bytes] = GLib.file_get_contents(`${EXT_DIR}/shortcuts/apps/vesktop.json`);
    const mapping = JSON.parse(new TextDecoder().decode(bytes));
    const menu = new ShortcutMenu('uuid', () => {});
    menu.setMapping(mapping, 'Vesktop');
    assert.deepEqual(menu.appMenuSource()().map(s => s.label), ['Relaunch']);
    assert.ok(!globalThis.gmTest.added.some(a => a.label === 'Vesktop'));
});

test('ShortcutMenu: a separator-only mapping stays on the bar', () => {
    const rec = reset();
    const menu = new ShortcutMenu('uuid');
    menu.setMapping({menus: [{label: 'Vesktop', items: [{separator: true}]}]}, 'Vesktop');
    assert.equal(menu.appMenuSource(), null);
    assert.deepEqual(rec.added.map(a => a.label), ['Vesktop']);
});

test('ShortcutMenu: identical fold-only updates reuse the source and its activation guard', () => {
    const rec = reset();
    let changes = 0;
    const menu = new ShortcutMenu('uuid', () => changes++);
    const mapping = {...MAPPING, menus: MAPPING.menus.slice(0, 1)};
    const window = {};
    menu.setMapping(mapping, 'Vesktop', window);
    const source = menu.appMenuSource();
    byLabel(source(), 'Relaunch').onActivate();
    menu.setMapping(mapping, 'Vesktop', window);
    assert.equal(menu.appMenuSource(), source);
    assert.equal(changes, 1);
    assert.equal(rec.buttons.length, 0);
    assert.equal(rec.sends[0].canActivate(), true);
    menu.setMapping(mapping, null, window);
    assert.equal(rec.sends[0].canActivate(), false);
    assert.equal(menu.appMenuSource(), null);
});

test('ShortcutMenu: replacing or clearing a mapping and changing windows expire rendered actions', () => {
    const {sends} = reset();
    const menu = new ShortcutMenu('uuid');
    const first = {};
    const second = {};
    menu.setMapping(MAPPING, 'Vesktop', first);
    const source = menu.appMenuSource();
    byLabel(source(), 'Relaunch').onActivate();
    const [action] = byLabel(source(), 'Sub').children;
    action.onActivate();
    menu.setMapping(MAPPING, 'Vesktop', second);
    assert.equal(sends[0].canActivate(), false, 'a queued shortcut expires after switching windows');
    assert.equal(sends[1].canActivate(), false, 'a queued action expires after switching windows');
    menu.setMapping(MAPPING, 'Vesktop', first);
    action.onActivate();
    assert.equal(sends.length, 2, 'a return to the first window cannot revive old actions');
    const replacement = {...MAPPING};
    const current = byLabel(menu.appMenuSource()(), 'Relaunch');
    menu.setMapping(replacement, 'Vesktop', first);
    current.onActivate();
    assert.equal(sends.length, 2, 'the old mapping expires on replacement');
    byLabel(menu.appMenuSource()(), 'Relaunch').onActivate();
    assert.equal(sends[2].canActivate(), true);
    menu.setMapping(null);
    assert.equal(sends[2].canActivate(), false, 'removing the mapping expires its actions');
    menu.setMapping(replacement, 'Vesktop', first);
    byLabel(menu.appMenuSource()(), 'Relaunch').onActivate();
    menu.clear();
    assert.equal(sends[3].canActivate(), false);
});

test('search finds native and mapped commands folded into the name menu', () => {
    const {sends} = reset();
    const native = new NativeMenu(makeProxy(), 'uuid');
    const key = 'native-key';
    const tree = [{label: '_Vesktop', children: [{label: 'Relaunch Native', key, action: true}]}];
    const menu = new ShortcutMenu('uuid');
    native.setItems(tree, 'Vesktop');
    menu.setMapping(MAPPING, 'Vesktop');
    const nativeKeys = [];
    const nativeMenus = native.searchMenus(tree, 'Vesktop', actionKey => nativeKeys.push(actionKey));
    const mappedMenus = menu.searchMenus(MAPPING, () => true);
    const results = search(buildIndex([...nativeMenus, ...mappedMenus]), 'relaunch');
    assert.deepEqual(results.map(result => result.label), ['Relaunch', 'Relaunch Native']);
    results.forEach(result => result.onActivate());
    assert.deepEqual(nativeKeys, [key]);
    assert.equal(sends[0].shortcut, '<Ctrl><Shift>R');
    assert.equal(sends[0].canActivate(), true);
});

await run();
