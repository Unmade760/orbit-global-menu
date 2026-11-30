import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';

import {test, run, assert} from './lib/testlib.js';
import {EXT_DIR} from './lib/stubbed.js';

Gtk.init();

const {captureShortcut} = await import(`file://${EXT_DIR}/prefsPages/shortcutCapture.js`);

function press(keyval, state) {
    const win = new Adw.Window();
    let captured = 'unset';
    captureShortcut({
        parentWindow: win,
        itemLabel: 'Reset Canvas',
        onCaptured: res => {
            captured = res;
        },
    });
    const dialog = win.get_dialogs().get_item(0);
    const controllers = dialog.observe_controllers();
    let keyController = null;
    for (let i = 0; i < controllers.get_n_items(); i++) {
        const c = controllers.get_item(i);
        if (c instanceof Gtk.EventControllerKey) {
            keyController = c;
            break;
        }
    }
    keyController.emit('key-pressed', keyval, 0, state);
    return captured;
}

test('plain BackSpace clears shortcut', () => {
    assert.equal(press(Gdk.KEY_BackSpace, 0), null);
});

test('plain Escape cancels shortcut capture', () => {
    assert.equal(press(Gdk.KEY_Escape, 0), undefined);
});

test('Ctrl+BackSpace is captured', () => {
    assert.equal(press(Gdk.KEY_BackSpace, Gdk.ModifierType.CONTROL_MASK), '<Control>BackSpace');
});

test('Ctrl+Escape is captured', () => {
    assert.equal(press(Gdk.KEY_Escape, Gdk.ModifierType.CONTROL_MASK), '<Control>Escape');
});

await run();
