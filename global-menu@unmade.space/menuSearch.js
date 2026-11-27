import Clutter from 'gi://Clutter';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {acceleratorLabel} from './accelerator.js';
import {buildIndex, search} from './searchIndex.js';
import {_} from './i18n.js';

const PATH_SEPARATOR = ' \u203a ';

// st has no css opacity so dim secondary text on the actor
// like the menu shortcut labels
const DIM_OPACITY = 140;

export class MenuSearch {
	constructor(getMenus, bindingAction) {
		this._getMenus = getMenus;
		this._bindingAction = bindingAction;
		this._backdrop = null;
		this._grab = null;
		this._entries = [];
		this._results = [];
		this._buttons = [];
		this._selected = -1;
	}

	toggle() {
		if (this._backdrop)
			this.close();
		else
			this.open();
	}

	open() {
		if (this._backdrop || global.stage.is_grabbed)
			return;
		const monitor = Main.layoutManager.focusMonitor ?? Main.layoutManager.primaryMonitor;
		if (!monitor)
			return;
		const backdrop = new St.Widget({reactive: true});
		this._backdrop = backdrop;
		backdrop.add_constraint(new Clutter.BindConstraint({
			source: global.stage,
			coordinate: Clutter.BindCoordinate.ALL,
		}));
		backdrop.connect('button-press-event', () => {
			this.close();
			return Clutter.EVENT_STOP;
		});
		backdrop.connect('captured-event', (actor, event) => {
			if (event.type() !== Clutter.EventType.KEY_PRESS || !this._bindingAction ||
				global.display.get_keybinding_action(event.get_key_code(), event.get_state()) !== this._bindingAction)
				return Clutter.EVENT_PROPAGATE;
			if (!(event.get_flags() & Clutter.EventFlags.FLAG_REPEATED))
				this.close();
			return Clutter.EVENT_STOP;
		});

		const top = Math.round(monitor.height / 8);
		const height = monitor.height - top - 12;
		const area = new St.Widget({
			layout_manager: new Clutter.BinLayout(),
			x: monitor.x,
			y: monitor.y + top,
			width: monitor.width,
			height,
			clip_to_allocation: true,
		});
		backdrop.add_child(area);

		const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
		const maxWidth = Math.max(0, Math.floor(monitor.width / scale) - 32);
		const maxHeight = Math.max(0, Math.floor(height / scale) - 24);
		const box = new St.BoxLayout({
			orientation: Clutter.Orientation.VERTICAL,
			style_class: 'popup-menu-content global-menu-search',
			style: `max-width: ${maxWidth}px; max-height: ${maxHeight}px;`,
			x_align: Clutter.ActorAlign.CENTER,
			y_align: Clutter.ActorAlign.START,
			reactive: true,
		});
		box.connect('button-press-event', () => Clutter.EVENT_STOP);
		area.add_child(box);

		this._entry = new St.Entry({
			style_class: 'global-menu-search-entry',
			hint_text: _('Search the menus'),
			can_focus: true,
			x_expand: true,
		});
		this._entry.clutter_text.connect('text-changed', () => this._update());
		this._entry.clutter_text.connect('activate', () => this._activate(this._selected));
		this._entry.clutter_text.connect('key-press-event', (actor, event) => this._onKeyPress(event));
		box.add_child(this._entry);

		this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
		this._scroll = new St.ScrollView({
			hscrollbar_policy: St.PolicyType.NEVER,
			vscrollbar_policy: St.PolicyType.AUTOMATIC,
			child: this._list,
		});
		box.add_child(this._scroll);

		Main.layoutManager.modalDialogGroup.add_child(backdrop);
		const grab = Main.pushModal(backdrop, {actionMode: Shell.ActionMode.SYSTEM_MODAL});
		if (this._backdrop !== backdrop)
			return;
		this._grab = grab;
		if (!this._grab || (this._grab.get_seat_state &&
			this._grab.get_seat_state() !== Clutter.GrabState.ALL)) {
			this.close();
			return;
		}
		Main.layoutManager.connectObject('monitors-changed', () => this.close(), backdrop);
		this._entries = buildIndex(this._getMenus());
		this._entry.grab_key_focus();
		this._update();
	}

	close() {
		const backdrop = this._backdrop;
		if (!backdrop)
			return;
		this._backdrop = null;
		if (this._grab) {
			Main.popModal(this._grab);
			this._grab = null;
		}
		backdrop.destroy();
		this._entry = null;
		this._list = null;
		this._scroll = null;
		this._entries = [];
		this._results = [];
		this._buttons = [];
		this._selected = -1;
	}

	destroy() {
		this.close();
		this._getMenus = null;
	}

	_onKeyPress(event) {
		switch (event.get_key_symbol()) {
		case Clutter.KEY_Escape:
			this.close();
			return Clutter.EVENT_STOP;
		case Clutter.KEY_Up:
			this._select(this._selected - 1);
			return Clutter.EVENT_STOP;
		case Clutter.KEY_Down:
			this._select(this._selected + 1);
			return Clutter.EVENT_STOP;
		case Clutter.KEY_Return:
		case Clutter.KEY_KP_Enter:
		case Clutter.KEY_ISO_Enter:
			this._activate(this._selected);
			return Clutter.EVENT_STOP;
		default:
			return Clutter.EVENT_PROPAGATE;
		}
	}

	_update() {
		this._list.destroy_all_children();
		const adjustment = this._scroll.vadjustment;
		adjustment.remove_transition('value');
		adjustment.value = 0;
		this._buttons = [];
		this._results = search(this._entries, this._entry.get_text());
		this._selected = -1;

		if (this._results.length === 0) {
			let hint = null;
			if (this._entries.length === 0)
				hint = _('This app has no menus to search');
			else if (this._entry.get_text().trim())
				hint = _('No menu item matches');
			this._scroll.visible = hint !== null;
			if (hint)
				this._list.add_child(new St.Label({text: hint, style_class: 'global-menu-search-hint', opacity: DIM_OPACITY}));
			return;
		}

		this._scroll.visible = true;
		this._results.forEach((result, index) => {
			const button = this._resultButton(result);
			button.connect('clicked', () => this._activate(index));
			button.connect('notify::allocation', () => {
				if (this._buttons[this._selected] === button)
					this._scrollTo(button);
			});
			this._list.add_child(button);
			this._buttons.push(button);
		});
		this._select(0);
	}

	_resultButton(result) {
		const content = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, x_expand: true});
		const row = new St.BoxLayout({x_expand: true});
		row.add_child(new St.Label({text: result.label, x_expand: true}));
		const accel = acceleratorLabel(result.accel);
		if (accel)
			row.add_child(new St.Label({text: accel, style_class: 'global-menu-accel', opacity: DIM_OPACITY}));
		content.add_child(row);
		if (result.path.length > 0) {
			content.add_child(new St.Label({
				text: result.path.join(PATH_SEPARATOR),
				style_class: 'global-menu-search-path',
				opacity: DIM_OPACITY,
			}));
		}
		return new St.Button({
			style_class: 'popup-menu-item global-menu-search-result',
			child: content,
			x_expand: true,
			can_focus: false,
			track_hover: true,
			accessible_name: [...result.path, result.label].join(PATH_SEPARATOR),
		});
	}

	_select(index) {
		if (this._buttons.length === 0)
			return;
		const count = this._buttons.length;
		this._buttons[this._selected]?.remove_style_pseudo_class('selected');
		this._selected = (index + count) % count;
		const button = this._buttons[this._selected];
		button.add_style_pseudo_class('selected');
		this._scrollTo(button);
	}

	_scrollTo(button) {
		if (button.has_allocation())
			ensureActorVisibleInScrollView(this._scroll, button);
	}

	_activate(index) {
		const result = this._results[index];
		if (!result || this._grab?.is_revoked())
			return;
		// the grab must be gone before keystrokes are sent to the app
		this.close();
		result.onActivate();
	}
}
