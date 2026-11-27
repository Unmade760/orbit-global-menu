import {joinSections} from './appMenuPartition.js';
import {_} from './i18n.js';
import {MenuBarButton} from './menuBarButton.js';
import {addBarButton} from './panelBar.js';

export function appNameLabel(appName, desktopLabel) {
	return appName ?? (desktopLabel.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim() || _('Desktop'));
}

function appActionSpecs(app, canActivate) {
	const guard = activate => () => {
		if (canActivate())
			activate();
	};
	const specs = [];
	if (app.can_open_new_window())
		specs.push({label: _('New Window'), onActivate: guard(() => app.open_new_window(-1))});
	const name = app.get_name();
	specs.push(
		{
			label: _('Hide %s').replace('%s', name),
			onActivate: guard(() => app.get_windows()
				.filter(w => w.can_minimize() && !w.minimized)
				.forEach(w => w.minimize())),
		},
		{separator: true},
		{label: _('Quit %s').replace('%s', name), onActivate: guard(() => app.request_quit())}
	);
	return specs;
}

export class AppNameMenu {
	constructor(uuid, settings) {
		this._settings = settings;
		this._app = null;
		this._window = null;
		this._windowVersion = 0;
		this._appMenuSource = null;
		this._button = new MenuBarButton(this._label(), {appName: true});
		this._button.setItems(() => {
			const version = this._windowVersion;
			const actions = this._app ? appActionSpecs(this._app, () => version === this._windowVersion) : [];
			return joinSections([this._appMenuSource?.() ?? [], actions]);
		});
		addBarButton(`${uuid}-app-name`, this._button, 0);
		settings.connectObject('changed::desktop-label',
			() => this._button.setLabel(this._label()), this._button);
	}

	get button() {
		return this._button;
	}

	setApp(app, window = null) {
		if (app !== this._app || window !== this._window) {
			this._windowVersion++;
			this.closeAllMenus();
		}
		this._app = app;
		this._window = window;
		this._button.setLabel(this._label());
	}

	setAppItems(source) {
		this._appMenuSource = source;
	}

	setVisible(visible) {
		this._button.visible = visible;
	}

	closeAllMenus() {
		this._button.menu.close();
	}

	destroy() {
		this._windowVersion++;
		this._button.destroy();
	}

	_label() {
		return appNameLabel(this._app?.get_name(), this._settings.get_string('desktop-label'));
	}
}
