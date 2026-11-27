from globalmenu.menu_model.menu_item import DbusAppMenuItem
from globalmenu.utils.menu import DbusMenu
from globalmenu.utils.service import MyService


class SearchableDbusMenu(DbusMenu):
	def _listen_menu_tree_signals(self):
		super()._listen_menu_tree_signals()
		proxy = self.session.get_object(MyService.BUS_NAME, MyService.BUS_PATH)
		proxy.connect_to_signal('ActivateSearchItemSignal', self._activate_search_item)

	@staticmethod
	def _is_action(data):
		if data.submenu:
			return False
		if isinstance(data, DbusAppMenuItem):
			return bool(data.label) and not data.separator
		return data.action.startswith(('app.', 'win.', 'unity.'))

	def _node_to_dict(self, tree, node):
		item = super()._node_to_dict(tree, node)
		data = node.data
		item['submenu'] = bool(data.submenu or getattr(data, 'app_menu', False) or tree.children(node.identifier))
		item['action'] = not item['submenu'] and self._is_action(data)
		return item

	def _activate_search_item(self, request, item_path):
		if not request or request != self.window.get_utf8_prop('_REQUEST'):
			return
		tree = self._menu_model.tree
		for node in tree.leaves():
			if node.data is None or node.data.text != item_path or not self._is_action(node.data):
				continue
			while node:
				data = node.data
				if data is not None and (not data.enabled or not getattr(data, 'visible', True)):
					return
				node = tree.parent(node.identifier)
			self.on_activate_menu_item(item_path)
			return
