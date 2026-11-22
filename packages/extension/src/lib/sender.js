// Who sent a message to the background. Only the extension's own pages (the popup, the options page, also when it is
// open in a tab) may ask for anything that spends money or changes state; a content script runs inside a web page and
// only reports what it sees (videos, streams, a page change), which the background takes before this check (F23).

/**
 * Is `sender` one of this extension's own pages? Its id is ours and its address is under our own base address
 * (chrome-extension://<id>/ or moz-extension://<uuid>/); a content script's address is the web page's.
 * @param {{ id?: string, url?: string } | undefined} sender
 * @param {string} ownId chrome.runtime.id
 * @param {string} ownBase chrome.runtime.getURL("")
 */
export function isOwnPage(sender, ownId, ownBase) {
  if (!sender || sender.id !== ownId || typeof sender.url !== "string" || !ownBase) return false;
  return sender.url.startsWith(ownBase);
}
