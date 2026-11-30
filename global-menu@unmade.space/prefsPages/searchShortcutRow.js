import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gtk from 'gi://Gtk';

import {captureShortcut} from './shortcutCapture.js';
import {_} from '../i18n.js';

function shortcutText(settings, key) {
	const [accel] = settings.get_strv(key);
	const [ok, keyval, mods] = accel ? Gtk.accelerator_parse(accel) : [false];
	return ok ? Gtk.accelerator_get_label(keyval, mods) : _('Disabled');
}

// a global grab on a bare or shift key would take it from every app
export function typesText(accel) {
	const [ok, keyval, mods] = Gtk.accelerator_parse(accel);
	if (!ok || (mods & ~Gdk.ModifierType.SHIFT_MASK) !== 0)
		return false;
	return keyval < Gdk.KEY_F1 || keyval > Gdk.KEY_F35;
}

export function createShortcutRow({settings, window, key, title, subtitle}) {
	const row = new Adw.ActionRow({title, subtitle, activatable: true});
	const label = new Gtk.Label({css_classes: ['dim-label'], valign: Gtk.Align.CENTER});
	row.add_suffix(label);

	const sync = () => label.set_label(shortcutText(settings, key));
	const id = settings.connect(`changed::${key}`, sync);
	row.connect('destroy', () => settings.disconnect(id));
	sync();

	row.connect('activated', () => captureShortcut({
		parentWindow: window,
		itemLabel: title,
		onCaptured: accel => {
			if (accel === undefined)
				return;
			if (accel && typesText(accel)) {
				const [, keyval, mods] = Gtk.accelerator_parse(accel);
				// Translators: %s is a key such as "A"; Ctrl, Alt and Super are key names
				row.subtitle = _('"%s" types text, so it needs Ctrl, Alt or Super')
					.replace('%s', Gtk.accelerator_get_label(keyval, mods));
				return;
			}
			row.subtitle = subtitle;
			settings.set_strv(key, accel ? [accel] : []);
		},
	}));
	return row;
}
