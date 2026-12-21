/**
 * What a person types into a search box, as a pattern that matches it
 * literally, ignoring case.
 *
 * Built straight from the text, "(" was a server error, "." matched anything,
 * and a crafted pattern could keep the database busy for as long as it liked.
 * Long input is cut short: nobody searches with a paragraph.
 */
const MAX = 100;

function escapeRegex(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function searchPattern(text) {
  return new RegExp(escapeRegex(String(text ?? '').trim().slice(0, MAX)), 'i');
}

/** The whole value, nothing either side, ignoring case. */
function exactPattern(text) {
  return new RegExp(`^${escapeRegex(String(text ?? '').trim().slice(0, MAX))}$`, 'i');
}

module.exports = { escapeRegex, searchPattern, exactPattern };
