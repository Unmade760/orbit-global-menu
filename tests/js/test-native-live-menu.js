import GLib from 'gi://GLib';

import {test, run, assert} from './lib/testlib.js';
import {importWithStubs} from './lib/stubbed.js';

const shell = globalThis.gmLiveMenu = {};
const stubs = {
    resources: {
        'resource:///org/gnome/shell/ui/popupMenu.js': 'export const Ornament = {NONE: 0, DOT: 1, CHECK: 2, HIDDEN: 3};',
    },
    locals: {
        'panelBar.js': `export function addBarButton(_role, button) {
    globalThis.gmLiveMenu.buttons.push(button);
}`,
        'appearance.js': `export function onMenuOpened(btn) {
    globalThis.gmLiveMenu.appearancePasses++;
    globalThis.gmLiveMenu.applyLabels(btn);
}`,
        'menuBarButton.js': `
const shell = globalThis.gmLiveMenu;

class ItemsMenu {
    constructor(parent = null) {
        this.parent = parent;
        this.actors = [];
        this.actor = {};
        this.isOpen = false;
        this.box = {
            get_child_at_index: index => this.actors[index],
            set_child_at_index: (actor, index) => {
                this.actors.splice(this.actors.indexOf(actor), 1);
                this.actors.splice(index, 0, actor);
            },
        };
    }

    _getMenuItems() { return this.actors.filter(actor => actor.row); }
    _updateSeparatorVisibility() {}
    isEmpty() { return !this._getMenuItems().some(item => !item.separator); }
    mapped() { return this.isOpen && (!this.parent || this.parent.mapped()); }
}

export class MenuBarButton {
    constructor(label, params = {}) {
        this.label = label;
        this.itemsMenu = new ItemsMenu();
        this.itemsMenu.isOpen = true;
        this._itemsSource = null;
        this._appName = !!params.appName;
        const handlers = [];
        this.menu = {
            isOpen: false,
            connect: (_signal, callback) => handlers.push(callback),
            disconnect: id => { handlers[id - 1] = null; },
            open: () => {
                if (this.menu.isOpen)
                    return;
                if (this._appName) {
                    this._rebuild(this._itemsSource());
                    if (this.itemsMenu.isEmpty())
                        return;
                }
                this.menu.isOpen = true;
                shell.grab = this.menu;
                shell.opens++;
                if (!this._appName)
                    this._rebuild(this._itemsSource());
                shell.applyLabels(this);
                params.onOpen?.(this);
                handlers.forEach(fn => fn?.(this.menu, true));
            },
            close: () => {
                if (!this.menu.isOpen)
                    return;
                this.menu.isOpen = false;
                if (shell.grab === this.menu)
                    shell.grab = null;
                params.onClose?.(this);
                handlers.forEach(fn => fn?.(this.menu, false));
            },
        };
    }

    setItems(source) {
        this._itemsSource = source;
        this.itemsMenu.actors = [];
    }

    setLabel(label) { this.label = label; }
    destroy() { this.menu.close(); }

    _rebuild(specs) {
        this.itemsMenu._getMenuItems().forEach(item => item.destroy());
        this._buildInto(specs, this.itemsMenu);
    }

    _buildInto(specs, parent) {
        for (const spec of specs) {
            const click = {
                pressed: false,
                handlers: new Map(),
                nextId: 0,
                connect(_signal, callback) {
                    this.handlers.set(++this.nextId, callback);
                    return this.nextId;
                },
                disconnect(id) { this.handlers.delete(id); },
                setPressed(pressed) {
                    this.pressed = pressed;
                    for (const callback of this.handlers.values())
                        callback();
                },
            };
            const accel = spec.accel ? {
                shown: true,
                writes: 0,
                get visible() { return this.shown; },
                set visible(visible) {
                    this.shown = visible;
                    this.writes++;
                },
                has_style_class_name: name => name === 'global-menu-accel',
            } : null;
            const item = {
                row: true,
                separator: !!spec.separator,
                label: {text: spec.separator ? '' : spec.label},
                accel,
                get_children: () => accel ? [accel] : [],
                _clickGesture: click,
                _globalMenuKey: spec.key,
                sensitive: spec.enabled !== false,
                activate: () => spec.onActivate?.(),
                get can_focus() { return !this.separator && this.sensitive; },
                setSensitive(enabled) { this.sensitive = enabled; },
                setOrnament(ornament) { this.ornament = ornament; },
                has_key_focus() { return shell.focus === this; },
                grab_key_focus() { shell.focus = this; },
                is_mapped: () => parent.mapped(),
                setSubmenuShown(open) {
                    if (open && !this.menu.isOpen)
                        shell.submenuOpens++;
                    this.menu.isOpen = open;
                },
                destroy() {
                    parent.actors = parent.actors.filter(actor => actor !== this && actor !== this.menu?.actor);
                    this.destroyed = true;
                    if (shell.hover === this)
                        shell.hover = null;
                    if (shell.focus === this)
                        shell.focus = null;
                    this.menu?._getMenuItems().forEach(child => child.destroy());
                },
            };
            item.actor = item;
            parent.actors.push(item);
            shell.built.push(spec.label);
            if (spec.children) {
                item.menu = new ItemsMenu(parent);
                parent.actors.push(item.menu.actor);
                this._buildInto(spec.children, item.menu);
            }
        }
    }
}`,
    },
};
const {NativeMenu} = await importWithStubs('nativeMenu.js', stubs);
const {NativeMenu: NativeMenuWithBrokenAppearance} = await importWithStubs('nativeMenu.js', {
    ...stubs,
    locals: {
        ...stubs.locals,
        'appearance.js': `globalThis.gmLiveMenu.appearanceImports++;
throw new Error('appearance module failed to load');`,
    },
});

const {joinSections} = await importWithStubs('appMenuPartition.js');

function setup(onMenusChanged, Menu = NativeMenu) {
    Object.assign(shell, {
        buttons: [], built: [], grab: null, opens: 0, focus: null, hover: null, activated: [],
        accelMode: 'always', appearancePasses: 0, appearanceImports: 0, submenuOpens: 0, quit: 0,
        applyLabels: btn => {
            const walk = menu => menu._getMenuItems().forEach(item => {
                if (item.accel)
                    item.accel.visible = shell.accelMode !== 'never';
                if (item.menu)
                    walk(item.menu);
            });
            walk(btn.itemsMenu);
        },
    });
    const proxy = {RequestMenuTree() {}, ActivateMenuItem: key => shell.activated.push(key)};
    const native = new Menu(proxy, 'test', onMenusChanged);
    native._settings = {
        get_string: key => {
            assert.equal(key, 'shortcut-labels');
            return shell.accelMode;
        },
    };
    return native;
}

const command = (key, props = {}) => ({key, label: key, ...props});
const top = (label, children) => ({key: label, label, children});
const rows = menu => menu._getMenuItems();
const labels = menu => rows(menu).map(item => item.separator ? '|' : item.label.text);
const idle = () => new Promise(resolve => GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
    resolve();
    return GLib.SOURCE_REMOVE;
}));

function appButton(native, source, before = []) {
    const button = new shell.buttons[0].constructor('App', {appName: true});
    button.setItems(() => joinSections([before, source() ?? [], [{label: 'Quit', onActivate: () => shell.quit++}]]));
    native.trackAppButton(button);
    return button;
}

test('an open popup shows rows the app adds removes and reorders', async () => {
    const native = setup();
    const more = command('More', {children: [command('Recent'), command('Clear')]});
    const file = top('File', [command('Save'), command('Remove'), more]);
    const edit = top('Edit', [command('Copy')]);
    try {
        native.setItems([file, edit]);
        const [{menu, itemsMenu}] = shell.buttons;
        menu.open();
        const [, removed, moreRow] = rows(itemsMenu);
        moreRow.setSubmenuShown(true);
        const [recent] = rows(moreRow.menu);
        recent.grab_key_focus();
        shell.hover = recent;

        const changed = {
            ...file,
            children: [
                {...more, children: [command('Added Nested'), command('Recent')]},
                {separator: true}, command('Added'), command('Save'),
            ],
        };
        native.setItems([edit, changed]);
        await idle();
        assert.deepEqual(labels(itemsMenu), ['More', '|', 'Added', 'Save']);
        const [newMore] = rows(itemsMenu);
        assert.deepEqual(labels(newMore.menu), ['Added Nested', 'Recent']);
        assert.equal(newMore.menu.isOpen, true, 'open submenu stays open');
        assert.equal(shell.focus, recent, 'focus stays on Recent');
        assert.equal(shell.hover, recent, 'hover stays on Recent');
        assert.equal(newMore, moreRow, 'submenu header stays in place');
        assert.equal(itemsMenu.actors[1], moreRow.menu.actor, 'submenu body follows its header');
        assert.equal(shell.submenuOpens, 1, 'submenu animation is not replayed');
        assert.deepEqual([menu.isOpen, shell.grab === menu, shell.opens], [true, true, 1]);
        removed.activate();
        rows(itemsMenu)[2].activate();
        assert.deepEqual(shell.activated, ['Added']);
        assert.deepEqual(shell.buttons.map(button => button.label), ['File', 'Edit'], 'bar waits for close');

        native.setItems([file, edit]);
        await idle();
        assert.deepEqual(labels(itemsMenu), ['Save', 'Remove', 'More'], 'back to the shown tree');
        menu.close();
        await idle();
        assert.deepEqual(shell.buttons.map(button => button.label), ['File', 'Edit']);
    } finally {
        native.destroy();
    }
});

test('a popup opened while a tree is pending shows the pending rows', async () => {
    const native = setup();
    const file = top('File', [command('Save')]);
    const edit = top('Edit', [command('Copy')]);
    try {
        native.setItems([file, edit]);
        const [fileButton, editButton] = shell.buttons;
        fileButton.menu.open();
        native.setItems([file, {...edit, children: [command('Copy'), command('Paste')]}]);
        fileButton.menu.close();
        editButton.menu.open();
        assert.deepEqual(labels(editButton.itemsMenu), ['Copy', 'Paste']);
        rows(editButton.itemsMenu)[1].activate();
        assert.deepEqual(shell.activated, ['Paste']);
        editButton.menu.close();
        await idle();
    } finally {
        native.destroy();
    }
});

test('a surviving popup that loses its last row closes and drops the grab', async () => {
    const native = setup();
    const file = top('File', [command('Save')]);
    const view = top('View', [command('Zoom')]);
    try {
        native.setItems([file, view]);
        const viewButton = shell.buttons[1];
        viewButton.menu.open();
        native.setItems([file, {...view, children: [{separator: true}]}]);
        await idle();
        assert.deepEqual([viewButton.menu.isOpen, shell.grab], [false, null]);
        await idle();
        assert.deepEqual(native._buttons.map(button => button.label), ['File', 'View']);
        native.setItems([file, view]);

        viewButton.menu.open();
        native.setItems([file]);
        await idle();
        assert.deepEqual([viewButton.menu.isOpen, shell.grab], [false, null], 'a menu that left the tree closes');
        await idle();
        assert.deepEqual(native._buttons.map(button => button.label), ['File']);

        native.setItems([file, view]);
        const [shownFile, shownView] = native._buttons;
        shownFile.menu.open();
        native.setItems([file, {...view, children: []}]);
        shownFile.menu.close();
        shownView.menu.open();
        await idle();
        assert.deepEqual([shownView.menu.isOpen, shell.grab], [false, null], 'opening an emptied menu closes it');
    } finally {
        native.destroy();
    }
});

test('two menus with the same name and key keep their own rows', async () => {
    const native = setup();
    const first = top('File', [command('Save')]);
    const second = top('File', [command('Print')]);
    try {
        native.setItems([first, second]);
        const [firstButton, secondButton] = shell.buttons;
        secondButton.menu.open();
        const update = tree => native.setItems(JSON.parse(JSON.stringify(tree)));
        update([{...second, children: [command('Print'), command('Export')]}, first]);
        await idle();
        assert.deepEqual(labels(secondButton.itemsMenu), ['Print', 'Export']);
        const changedSecond = {...second, children: [command('Share')]};
        update([changedSecond, first]);
        await idle();
        assert.deepEqual(labels(secondButton.itemsMenu), ['Share']);
        const changedFirst = {...first, children: [command('Save'), command('Open')]};
        update([changedSecond, changedFirst]);
        await idle();
        assert.deepEqual(labels(secondButton.itemsMenu), ['Share']);
        update([changedSecond]);
        await idle();
        assert.deepEqual([secondButton.menu.isOpen, shell.grab], [true, secondButton.menu]);
        assert.deepEqual(labels(secondButton.itemsMenu), ['Share']);
        update([changedSecond, changedFirst]);
        await idle();
        secondButton.menu.close();
        firstButton.menu.open();
        assert.deepEqual(labels(firstButton.itemsMenu), ['Save', 'Open']);
    } finally {
        native.destroy();
    }
});

test('rows added to an open popup keep shortcut labels hidden when set to never', async () => {
    const native = setup();
    shell.accelMode = 'never';
    const edit = top('Edit', [command('Copy', {accel: '<Control>c'})]);
    try {
        native.setItems([edit]);
        const [{menu, itemsMenu}] = shell.buttons;
        menu.open();
        assert.deepEqual(rows(itemsMenu).map(item => item.accel.visible), [false]);
        native.setItems([{...edit, children: [...edit.children, command('Paste', {accel: '<Control>v'})]}]);
        await idle();
        assert.deepEqual(labels(itemsMenu), ['Copy', 'Paste']);
        assert.deepEqual(rows(itemsMenu).map(item => item.accel.visible), [false, false]);
    } finally {
        native.destroy();
    }
});

test('an open app name popup updates its native and folded sections in place', async () => {
    let source = null;
    const native = setup(current => {
        source = current;
    });
    const file = top('File', [command('Save')]);
    const app = {...top('Application', [command('Preferences')]), appMenu: true};
    const editor = top('Editor', [command('About')]);
    native.setItems([file, app, editor], 'Editor');
    const button = appButton(native, () => source?.(), [{label: 'Shortcut'}]);
    try {
        button.menu.open();
        const {itemsMenu} = button;
        assert.deepEqual(labels(itemsMenu), ['Shortcut', '|', 'Preferences', '|', 'About', '|', 'Quit']);
        const [shortcut, , prefs, , , , quit] = rows(itemsMenu);
        prefs.grab_key_focus();
        native.setItems([file, app, {...editor, children: [command('New')]}], 'Editor');
        await idle();
        assert.deepEqual(labels(itemsMenu), ['Shortcut', '|', 'Preferences', '|', 'New', '|', 'Quit']);
        assert.equal(shell.focus, prefs);
        native.setItems([file], 'Editor');
        await idle();
        assert.deepEqual(labels(itemsMenu), ['Shortcut', '|', 'Quit']);
        prefs.activate();
        assert.deepEqual(shell.activated, []);
        native.setItems([file, app], 'Editor');
        await idle();
        assert.deepEqual(labels(itemsMenu), ['Shortcut', '|', 'Preferences', '|', 'Quit']);
        assert.deepEqual([button.menu.isOpen, shell.grab === button.menu, shell.opens], [true, true, 1]);
        const [, , stale] = rows(itemsMenu);
        native.invalidate();
        native.setItems([file, app], 'Editor');
        await idle();
        stale.activate();
        rows(itemsMenu)[2].activate();
        assert.deepEqual(shell.activated, ['Preferences']);
        assert.equal(rows(itemsMenu)[0], shortcut);
        assert.equal(rows(itemsMenu).at(-1), quit);
        quit.activate();
        assert.equal(shell.quit, 1);
    } finally {
        native.destroy();
        button.destroy();
    }
});

test('the first native section appears in an already open app name popup', async () => {
    let source;
    const native = setup(current => {
        source = current;
    });
    const file = top('File', [command('Save')]);
    native.setItems([file]);
    const button = appButton(native, () => source?.(), [{label: 'Shortcut'}]);
    try {
        button.menu.open();
        assert.deepEqual(labels(button.itemsMenu), ['Shortcut', '|', 'Quit']);
        const app = {...top('Application', [command('Preferences')]), appMenu: true};
        native.setItems([file, app]);
        await idle();
        assert.deepEqual(labels(button.itemsMenu), ['Shortcut', '|', 'Preferences', '|', 'Quit']);
        assert.equal(shell.grab, button.menu);
    } finally {
        native.destroy();
        button.destroy();
    }
});

test('an unrelated update leaves rows and popup appearance alone', async () => {
    let source;
    const native = setup(current => {
        source = current;
    });
    const file = top('File', [command('Save')]);
    const app = {...top('Application', [command('Preferences')]), appMenu: true};
    native.setItems([file, app]);
    const button = appButton(native, () => source?.(), [{label: 'Shortcut', accel: '<Control>s'}]);
    try {
        button.menu.open();
        const shown = rows(button.itemsMenu);
        const accelWrites = shown[0].accel.writes;
        native.setItems([{...file, children: [command('Save As')]}, app]);
        await idle();
        assert.ok(rows(button.itemsMenu).every((row, index) => row === shown[index]));
        assert.equal(shell.appearancePasses, 0);
        native.setItems([file, {...app, children: [command('Preferences'), command('Help')]}]);
        await idle();
        assert.equal(rows(button.itemsMenu)[0], shown[0]);
        assert.equal(rows(button.itemsMenu).at(-1), shown.at(-1));
        assert.equal(shown[0].accel.writes, accelWrites);
        assert.equal(shell.appearancePasses, 0);
    } finally {
        native.destroy();
        button.destroy();
    }
});

test('rows returning before idle keep the popup and grab', async () => {
    const native = setup();
    const file = top('File', [command('Save')]);
    try {
        native.setItems([file]);
        const [{menu, itemsMenu}] = shell.buttons;
        menu.open();
        native.setItems([{...file, children: []}]);
        native.setItems([{...file, children: [command('Open')]}]);
        await idle();
        assert.deepEqual([menu.isOpen, shell.grab === menu, shell.opens], [true, true, 1]);
        assert.deepEqual(labels(itemsMenu), ['Open']);
        native.setItems([{...file, children: []}]);
        native.setItems([file]);
        await idle();
        assert.equal(shell.grab, menu);
        assert.deepEqual(labels(itemsMenu), ['Save']);
    } finally {
        native.destroy();
    }
});

test('updates wait for a pressed row and use the latest tree after release', async () => {
    const native = setup();
    const file = top('File', [command('save', {label: 'Save'})]);
    try {
        native.setItems([file]);
        const [{menu, itemsMenu}] = shell.buttons;
        menu.open();
        const [pressed] = rows(itemsMenu);
        pressed._clickAction = pressed._clickGesture;
        pressed._clickGesture = null;
        pressed._clickAction.setPressed(true);
        native.setItems([{...file, children: [command('save', {label: 'Save As'})]}]);
        await idle();
        assert.equal(rows(itemsMenu)[0], pressed);
        native.setItems([{...file, children: [command('save', {label: 'Save Again'})]}]);
        native.setItems([{...file, children: [command('save', {label: 'Save Now'})]}]);
        await idle();
        assert.equal(rows(itemsMenu)[0], pressed);
        pressed._clickAction.setPressed(false);
        if (!pressed.destroyed)
            pressed.activate();
        assert.deepEqual(shell.activated, ['save']);
        await idle();
        assert.deepEqual(labels(itemsMenu), ['Save Now']);
        assert.equal(pressed._clickAction.handlers.size, 0);
        assert.deepEqual(shell.built, ['Save', 'Save Now']);
        native.setItems([{...file, children: [command('Intermediate')]}]);
        native.setItems([{...file, children: [command('Final')]}]);
        await idle();
        assert.deepEqual(shell.built, ['Save', 'Save Now', 'Final']);
    } finally {
        native.destroy();
    }
});

test('removing the focused row focuses the nearest surviving command', async () => {
    const native = setup();
    const file = top('File', [command('Save'), command('Remove'), command('Print')]);
    try {
        native.setItems([file]);
        const [{menu, itemsMenu}] = shell.buttons;
        menu.open();
        const [, removed, print] = rows(itemsMenu);
        removed.grab_key_focus();
        native.setItems([{...file, children: [file.children[0], {separator: true}, file.children[2]]}]);
        await idle();
        assert.equal(shell.focus, print);
    } finally {
        native.destroy();
    }
});

test('live rows use Never without loading appearance and disable discards pending work', async () => {
    let source;
    const native = setup(current => {
        source = current;
    }, NativeMenuWithBrokenAppearance);
    shell.accelMode = 'never';
    const file = top('File', [command('Save')]);
    const app = {...top('Application', [command('Preferences')]), appMenu: true};
    native.setItems([file, app]);
    const button = appButton(native, () => source?.());
    try {
        button.menu.open();
        native.setItems([file, {...app, children: [command('Help', {accel: '<Control>h'})]}]);
        await idle();
        assert.deepEqual(labels(button.itemsMenu), ['Help', '|', 'Quit']);
        assert.equal(rows(button.itemsMenu)[0].accel.visible, false);
        const [help] = rows(button.itemsMenu);
        help._clickGesture.setPressed(true);
        native.setItems([file, app]);
        await idle();
        assert.equal(help._clickGesture.handlers.size, 1);
        native.setItems([file]);
        native.destroy();
        help._clickGesture.setPressed(false);
        await idle();
        assert.equal(help._clickGesture.handlers.size, 0);
        assert.deepEqual(labels(button.itemsMenu), ['Help', '|', 'Quit']);
        assert.equal(shell.appearanceImports, 0);
    } finally {
        native.destroy();
        button.destroy();
    }
});

await run();
