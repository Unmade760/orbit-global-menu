import re



def match_replace(pattern, replacement, text):
	regex = re.compile(pattern, re.IGNORECASE)
	return regex.sub(replacement, text)


def normalize_string(string):
	string = match_replace(r'[^\w]', ' ', string)
	string = match_replace(r'\s+', ' ', string)

	return string.lower().strip()


def contains_words(text, words, require_all=True):
	for word in words:
		if word in text:
			if not require_all:
				return True
		elif require_all:
			return False

	return require_all


class FuzzyMatch(object):

	def __init__(self, text):
		self.score = -1
		self.query = ''
		self.value = normalize_string(text)

	def set_query(self, query):
		if bool(query) and query != self.query:
			self.query = query
			self.score = self.get_score(query)

	def get_score(self, query):
		query = normalize_string(query)
		words = query.split(' ')

		if not contains_words(self.value, words):
			return -1
		else:
			return 1
