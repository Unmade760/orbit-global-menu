import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import {acceleratorLabel} from './accelerator.js';
import * as Appearance from './appearance.js';
import {buildIndex, search, UsageHistory} from './searchIndex.js';
import {_} from './i18n.js';

const PATH_SEPARATOR = ' \u203a ';
const VISIBLE_ROWS = 8;
// match the shell modal dialog fade
const OPEN_AND_CLOSE_TIME = 100;
const FOCUS_POLL_MS = 10;
const FOCUS_WAIT_US = 200_000;

// st has no css opacity so dim secondary text on the actor
// like the menu shortcut labels
const DIM_OPACITY = 140;

function markup(text, ranges) {
	let out = '';
	let at = 0;
	for (const [start, end] of ranges) {
		out += `${GLib.markup_escape_text(text.slice(at, start), -1)}<b>${GLib.markup_escape_text(text.slice(start, end), -1)}</b>`;
		at = end;
	}
	return out + GLib.markup_escape_text(text.slice(at), -1);
}

export class MenuSearch {
	constructor(getMenus, bindingAction, {getApp = null, isLoading = null, requestMenus = null} = {}) {
		this._getMenus = getMenus;
		this._bindingAction = bindingAction;
		this._getApp = getApp;
		this._isLoading = isLoading;
		this._requestMenus = requestMenus;
		this._usage = new UsageHistory();
		this._app = null;
		this._backdrop = null;
		this._box = null;
		this._grab = null;
		this._focus = null;
		this._opening = false;
		this._finishClose = null;
		this._activationId = 0;
		this._entries = [];
		this._results = [];
		this._buttons = [];
		this._selected = -1;
	}

	get isOpen() {
		return this._backdrop !== null;
	}

	toggle() {
		if (this._backdrop)
			this.close();
		else
			this.open();
	}

	open() {
		if (this.isOpen || this._opening || global.stage.is_grabbed)
			return;
		const monitor = Main.layoutManager.focusMonitor ?? Main.layoutManager.primaryMonitor;
		if (!monitor)
			return;
		this._cancelActivation();
		this._finishClose?.();
		const focus = global.display.focus_window;
		const app = this._getApp?.() ?? null;
		const entries = buildIndex(this._getMenus(true));
		const backdrop = new St.Widget({reactive: true});
		this._backdrop = backdrop;
		this._focus = focus;
		backdrop.add_constraint(new Clutter.BindConstraint({
			source: global.stage,
			coordinate: Clutter.BindCoordinate.ALL,
		}));
		backdrop.connectObject('button-press-event', () => {
			this.close();
			return Clutter.EVENT_STOP;
		}, backdrop);
		backdrop.connectObject('captured-event', (actor, event) => {
			if (event.type() !== Clutter.EventType.KEY_PRESS || !this._bindingAction ||
				global.display.get_keybinding_action(event.get_key_code(), event.get_state()) !== this._bindingAction)
				return Clutter.EVENT_PROPAGATE;
			if (!(event.get_flags() & Clutter.EventFlags.FLAG_REPEATED))
				this.close();
			return Clutter.EVENT_STOP;
		}, backdrop);

		const top = Math.round(monitor.height / 6);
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
		const layoutStyle = `max-width: ${maxWidth}px; max-height: ${maxHeight}px;`;
		const box = new St.BoxLayout({
			orientation: Clutter.Orientation.VERTICAL,
			style_class: 'popup-menu-content global-menu-search',
			style: layoutStyle,
			x_align: Clutter.ActorAlign.CENTER,
			y_align: Clutter.ActorAlign.START,
			reactive: true,
		});
		this._box = box;
		box.connectObject('button-press-event', () => Clutter.EVENT_STOP, backdrop);
		area.add_child(box);

		const hint = app?.name ? _('Search %s menus').replace('%s', app.name) : _('Search the menus');
		this._entry = new St.Entry({
			style_class: 'search-entry global-menu-search-entry',
			hint_text: hint,
			accessible_name: hint,
			primary_icon: new St.Icon({style_class: 'search-entry-icon', icon_name: 'edit-find-symbolic'}),
			can_focus: true,
			x_expand: true,
		});
		this._entry.clutter_text.connectObject('text-changed', () => this._update(), backdrop);
		this._entry.clutter_text.connectObject('activate', () => this._activate(this._selected), backdrop);
		this._entry.clutter_text.connectObject('key-press-event', (actor, event) => this._onKeyPress(event), backdrop);
		box.add_child(this._entry);

		this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
		this._scroll = new St.ScrollView({
			style_class: 'global-menu-search-results',
			hscrollbar_policy: St.PolicyType.NEVER,
			vscrollbar_policy: St.PolicyType.AUTOMATIC,
			child: this._list,
		});
		box.add_child(this._scroll);

		Main.layoutManager.modalDialogGroup.add_child(backdrop);
		this._opening = true;
		try {
			const grab = Main.pushModal(backdrop, {actionMode: Shell.ActionMode.SYSTEM_MODAL});
			if (this._backdrop !== backdrop) {
				if (grab)
					Main.popModal(grab);
				return;
			}
			this._grab = grab;
		} finally {
			this._opening = false;
			if (!this._grab)
				this.close(false);
			this._finishClose?.();
		}
		if (!this._grab)
			return;
		if (this._grab.get_seat_state && this._grab.get_seat_state() !== Clutter.GrabState.ALL) {
			this.close(false);
			return;
		}
		try {
			Main.layoutManager.connectObject('monitors-changed', () => this.close(), backdrop);
			this._app = app;
			this._entries = entries;
			Appearance.onSearchOpened(box, layoutStyle);
			this._entry.grab_key_focus();
			this._update();
			if (box.ease) {
				box.opacity = 0;
				box.ease({
					opacity: 255,
					duration: OPEN_AND_CLOSE_TIME,
					mode: Clutter.AnimationMode.EASE_OUT_QUAD,
				});
			}
			this._requestMenus?.();
		} catch (error) {
			this.close(false);
			throw error;
		}
	}

	refresh() {
		if (!this._backdrop || !this._grab)
			return;
		this._entries = buildIndex(this._getMenus());
		this._update(true);
	}

	close(animate = true) {
		this._cancelActivation();
		const backdrop = this._backdrop;
		if (!backdrop)
			return;
		const box = this._box;
		const grab = this._grab;
		Main.layoutManager.disconnectObject(backdrop);
		backdrop.disconnectObject(backdrop);
		box.disconnectObject(backdrop);
		this._entry.clutter_text.disconnectObject(backdrop);
		for (const button of this._buttons)
			button.disconnectObject(backdrop);
		this._backdrop = null;
		this._box = null;
		this._grab = null;
		this._focus = null;
		this._entry = null;
		this._list = null;
		this._scroll = null;
		this._entries = [];
		this._results = [];
		this._buttons = [];
		this._selected = -1;
		this._app = null;

		const finish = this._finishClose = () => {
			if (this._finishClose !== finish)
				return;
			this._finishClose = null;
			box.remove_all_transitions();
			Appearance.onSearchClosed(box);
			backdrop.destroy();
		};
		backdrop.reactive = false;
		if (this._opening)
			return;
		if (grab)
			Main.popModal(grab);
		if (this._finishClose !== finish)
			return;
		if (!animate || !box.ease) {
			finish();
			return;
		}
		box.ease({
			opacity: 0,
			duration: OPEN_AND_CLOSE_TIME,
			mode: Clutter.AnimationMode.EASE_OUT_QUAD,
			onStopped: finish,
		});
	}

	destroy() {
		this.close(false);
		if (!this._opening)
			this._finishClose?.();
		this._usage.clear();
		this._getMenus = null;
		this._getApp = null;
		this._isLoading = null;
		this._requestMenus = null;
	}

	_onKeyPress(event) {
		const empty = this._entry.get_text() === '';
		const ctrl = (event.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
		switch (event.get_key_symbol()) {
		case Clutter.KEY_Escape:
			if (empty)
				this.close();
			else
				this._entry.set_text('');
			return Clutter.EVENT_STOP;
		case Clutter.KEY_Up:
			this._select(this._selected - 1);
			return Clutter.EVENT_STOP;
		case Clutter.KEY_Down:
			this._select(this._selected + 1);
			return Clutter.EVENT_STOP;
		case Clutter.KEY_Page_Up:
			this._select(Math.max(0, this._selected - VISIBLE_ROWS));
			return Clutter.EVENT_STOP;
		case Clutter.KEY_Page_Down:
			this._select(Math.min(this._buttons.length - 1, this._selected + VISIBLE_ROWS));
			return Clutter.EVENT_STOP;
		case Clutter.KEY_Home:
		case Clutter.KEY_End:
			if (!empty && !ctrl)
				return Clutter.EVENT_PROPAGATE;
			this._select(event.get_key_symbol() === Clutter.KEY_Home ? 0 : this._buttons.length - 1);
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

	_update(keepSelection = false) {
		const selectedId = keepSelection ? this._results[this._selected]?.id : undefined;
		const backdrop = this._backdrop;
		for (const button of this._buttons)
			button.disconnectObject(backdrop);
		this._list.destroy_all_children();
		if (!keepSelection) {
			const adjustment = this._scroll.vadjustment;
			adjustment.remove_transition('value');
			adjustment.value = 0;
		}
		this._buttons = [];
		this._selected = -1;

		const query = this._entry.get_text();
		const appId = this._app?.id ?? null;
		this._results = query.trim()
			? search(this._entries, query, undefined, entry => this._usage.count(appId, entry))
			: this._usage.recent(appId, this._entries);

		const loading = this._isLoading?.() ?? false;
		let hint = null;
		if (loading)
			hint = _('Loading menus…');
		else if (this._results.length > 0)
			hint = null;
		else if (query.trim())
			hint = _('No matching menu items');
		else if (this._entries.length === 0)
			hint = _('This app has no menus to search');
		else
			hint = _('Type to search the menus');

		this._results.forEach((result, index) => {
			const button = this._resultButton(result);
			button.connectObject('clicked', () => this._activate(index), backdrop);
			// keep selection when rows slide under a still pointer
			button.connectObject('motion-event', () => {
				if (this._selected !== index)
					this._select(index, false);
				return Clutter.EVENT_PROPAGATE;
			}, backdrop);
			button.connectObject('notify::allocation', () => {
				if (this._buttons[this._selected] === button)
					this._scrollTo(button);
			}, backdrop);
			this._list.add_child(button);
			this._buttons.push(button);
		});
		if (hint) {
			this._list.add_child(new St.Label({
				text: hint,
				style_class: 'global-menu-search-hint',
				opacity: DIM_OPACITY,
			}));
		}
		this._fitRows();

		const kept = this._results.findIndex(result => result.id === selectedId);
		this._select(kept >= 0 ? kept : 0);
	}

	_fitRows() {
		const first = this._list.get_first_child?.();
		if (!first || !first.get_stage?.()) {
			this._scroll.set_style(null);
			return;
		}
		const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
		const [, rowHeight] = first.get_preferred_height(-1);
		this._scroll.set_style(`max-height: ${Math.ceil(rowHeight * VISIBLE_ROWS / scale)}px;`);
	}

	_resultButton(result) {
		const row = new St.BoxLayout({style_class: 'global-menu-search-row', x_expand: true});
		const label = new St.Label({style_class: 'global-menu-search-label', y_align: Clutter.ActorAlign.CENTER});
		label.clutter_text.set_markup(markup(result.label, result.ranges ?? []));
		row.add_child(label);
		row.add_child(new St.Label({
			text: result.path.join(PATH_SEPARATOR),
			style_class: 'global-menu-search-path',
			opacity: DIM_OPACITY,
			x_expand: true,
			y_align: Clutter.ActorAlign.CENTER,
		}));
		const accel = acceleratorLabel(result.accel);
		if (accel) {
			row.add_child(new St.Label({
				text: accel,
				style_class: 'global-menu-accel',
				opacity: DIM_OPACITY,
				y_align: Clutter.ActorAlign.CENTER,
			}));
		}
		const name = [...result.path, result.label].join(PATH_SEPARATOR);
		return new St.Button({
			style_class: 'popup-menu-item global-menu-search-result',
			child: row,
			x_expand: true,
			can_focus: false,
			accessible_name: accel ? `${name}, ${accel}` : name,
		});
	}

	_select(index, scroll = true) {
		if (this._buttons.length === 0)
			return;
		const count = this._buttons.length;
		this._buttons[this._selected]?.remove_style_pseudo_class('selected');
		this._selected = (index + count) % count;
		const button = this._buttons[this._selected];
		button.add_style_pseudo_class('selected');
		if (scroll)
			this._scrollTo(button);
	}

	_scrollTo(button) {
		if (button.has_allocation())
			ensureActorVisibleInScrollView(this._scroll, button);
	}

	_activate(index) {
		const result = this._results[index];
		if (!result || !this._grab || this._grab.is_revoked())
			return;
		const focus = this._focus;
		const appId = this._app?.id ?? null;
		this.close();
		const deadline = GLib.get_monotonic_time() + FOCUS_WAIT_US;
		const tryDispatch = () => {
			const current = global.display.focus_window;
			if (!this._getMenus || !focus || global.stage.is_grabbed || GLib.get_monotonic_time() >= deadline)
				return true;
			if (!current)
				return false;
			if (current === focus) {
				result.onActivate(() => {
					if (this._getMenus)
						this._usage.record(appId, result);
				});
			}
			return true;
		};
		if (!tryDispatch()) {
			this._activationId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FOCUS_POLL_MS, () => {
				const id = this._activationId;
				this._activationId = 0;
				if (tryDispatch())
					return GLib.SOURCE_REMOVE;
				this._activationId = id;
				return GLib.SOURCE_CONTINUE;
			});
		}
	}

	_cancelActivation() {
		if (this._activationId)
			GLib.source_remove(this._activationId);
		this._activationId = 0;
	}
}
