// Turns a streaming site's page title into the name of the video, e.g.
// "Watch Night Train (2026) Online Free on ExampleTV" -> "Night Train (2026)".
// Shared by the popup (script tag) and the background worker (importScripts).

// Bump on every change to background.js or the engine protocol. The popup reloads from disk each time it
// opens but the background worker only on "Reload" in chrome://extensions, so the popup compares this.
const STREAMLET_BUILD = 1;

const SITE_WORDS = /\.(?:com|net|org|to|tv|cc|me|io|ru|ws|site)\b|watch|free|online|stream|movies?|flix|hd|cinema|tv|youtube|api/i;

function cleanTitle(raw) {
  // YouTube prefixes the tab title with the notification count: "(9+) Title - YouTube".
  const original = String(raw || "").replace(/\s+/g, " ").replace(/^\(\d+\+?\)\s*/, "").trim();
  let title = original;
  let stripped = false;
  const cut = (next) => {
    if (next && next !== title) {
      title = next;
      stripped = true;
    }
  };

  // Movies carry their year: everything after "(2026)" is site text.
  const year = title.match(/^(.*?\(\d{4}\))\s*\S/);
  if (year) cut(year[1]);

  // "... Online Free on Site", "... - Watch Online", "... Full Movie", "... in HD".
  cut(title.replace(
    /\s+(?:[-–—|:]\s*)?(?:watch\s+)?(?:online|free|full\s+movie|streaming|in\s+hd|hd)\b.*$/i, ""));

  // A trailing "| Site" or "- Site.com" segment, only when it looks like a site name.
  const site = title.match(/^(.*\S)\s+[|\-–—]\s+([^|\-–—]*)$/);
  if (site && SITE_WORDS.test(site[2])) {
    cut(site[1]);
  }

  // A leading "Site | Title" segment: "MoviesAPI | The Conjuring (2013)".
  const lead = title.match(/^([^|]*\S)\s+\|\s+(\S.*)$/);
  if (lead && !/\d{4}/.test(lead[1]) && SITE_WORDS.test(lead[1])) cut(lead[2]);

  // "Watch Dogs" is a real title, so the leading verb only goes when site text was removed too.
  if (stripped) cut(title.replace(/^(?:watch|stream|download)\s+/i, ""));

  title = title.replace(/[\s\-–—|:,]+$/, "").trim();
  return title || original;
}
