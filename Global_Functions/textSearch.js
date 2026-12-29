// Case-insensitive "contains" search over several fields, for list pages'
// search boxes. The text is matched literally, never as a pattern.

const MAX_SEARCH_LENGTH = 100;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A Mongo `$or` clause matching `search` in any of `fields`, or null when
// there is nothing to search for.
function searchAcross(fields, search) {
  if (typeof search !== 'string' || !search.trim()) return null;
  const term = new RegExp(escapeRegex(search.trim().slice(0, MAX_SEARCH_LENGTH)), 'i');
  return fields.map((field) => ({ [field]: term }));
}

module.exports = { escapeRegex, searchAcross, MAX_SEARCH_LENGTH };
