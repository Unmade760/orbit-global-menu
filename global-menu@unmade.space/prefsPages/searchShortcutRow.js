import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';

import {captureShortcut} from './shortcutCapture.js';
import {_} from '../i18n.js';

const KEY = 'search-menus-key';

function shortcutText(settings) {
	const [accel] = settings.get_strv(KEY);
	const [ok, keyval, mods] = accel ? Gtk.accelerator_parse(accel) : [false];
	return ok ? Gtk.accelerator_get_label(keyval, mods) : _('Disabled');
}

export function createSearchShortcutRow({settings, window}) {
	const title = _('Search the menus');
	const row = new Adw.ActionRow({
		title,
		subtitle: _('Find a command in the focused app\'s menus by typing its name'),
		activatable: true,
	});
	const label = new Gtk.Label({css_classes: ['dim-label'], valign: Gtk.Align.CENTER});
	row.add_suffix(label);

	const sync = () => label.set_label(shortcutText(settings));
	const id = settings.connect(`changed::${KEY}`, sync);
	row.connect('destroy', () => settings.disconnect(id));
	sync();

	row.connect('activated', () => captureShortcut({
		parentWindow: window,
		itemLabel: title,
		onCaptured: accel => {
			if (accel !== undefined)
				settings.set_strv(KEY, accel ? [accel] : []);
		},
	}));
	return row;
}
