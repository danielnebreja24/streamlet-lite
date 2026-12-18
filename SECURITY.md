# Security policy

## Supported versions

Only the newest release receives fixes. Get it from the [Releases page](https://github.com/danielnebreja24/streamlet-lite/releases).

## Reporting a vulnerability

Please **don't** report security problems in a public issue.

Instead, report them privately through GitHub: open the repository's **Security** tab and click **Report a vulnerability**. Include:

- what the problem is and what an attacker could do with it,
- the steps or a test page that shows it,
- the browser and extension version you used.

You should get a reply within 7 days. Once a fix is released, you'll be credited in the changelog unless you'd rather not be.

## Scope

Examples of what counts:

- a web page that can make the extension fetch addresses on the user's local network,
- a web page that can control the extension, read its data or trigger saves without the user,
- the extension sending cookies, login details or other user data anywhere,
- a crafted playlist that crashes the browser or fills the disk despite the built-in limits.

Not in scope: sites whose videos can't be saved, and DRM-protected streams (the extension deliberately refuses them).
