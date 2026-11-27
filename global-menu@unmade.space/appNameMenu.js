import {_} from './i18n.js';
import {MenuBarButton} from './menuBarButton.js';
import {addBarButton} from './panelBar.js';

export function appNameLabel(appName, desktopLabel) {
	return appName ?? (desktopLabel.replace(/[\r\n\u2028\u2029]+/gu, ' ').trim() || _('Desktop'));
}

function appMenuSpecs(app, appMenuSource) {
	const specs = appMenuSource ? [...appMenuSource()] : [];
	if (!app)
		return specs;
	if (specs.length > 0)
		specs.push({separator: true});
	if (app.can_open_new_window())
		specs.push({label: _('New Window'), onActivate: () => app.open_new_window(-1)});
	const name = app.get_name();
	specs.push(
		{
			label: _('Hide %s').replace('%s', name),
			onActivate: () => app.get_windows()
				.filter(w => w.can_minimize() && !w.minimized)
				.forEach(w => w.minimize()),
		},
		{separator: true},
		{label: _('Quit %s').replace('%s', name), onActivate: () => app.request_quit()}
	);
	return specs;
}

export class AppNameMenu {
	constructor(uuid, settings) {
		this._settings = settings;
		this._app = null;
		this._appMenuSource = null;
		this._button = new MenuBarButton(this._label(), {appName: true});
		this._button.setItems(() => appMenuSpecs(this._app, this._appMenuSource));
		addBarButton(`${uuid}-app-name`, this._button, 0);
		settings.connectObject('changed::desktop-label',
			() => this._button.setLabel(this._label()), this._button);
	}

	setApp(app) {
		if (app !== this._app)
			this.closeAllMenus();
		this._app = app;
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
		this._button.destroy();
	}

	_label() {
		return appNameLabel(this._app?.get_name(), this._settings.get_string('desktop-label'));
	}
}
