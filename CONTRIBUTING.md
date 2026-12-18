# Contributing

Thanks for helping. Bug reports, fixes and small improvements are welcome.

## Reporting a bug

Open an issue with the **Bug report** template. The most useful details are:

- your browser and its version, and your operating system,
- the extension version (on your browser's extensions page),
- the exact message the popup showed,
- the site, if it is public. Don't share links to private or paid content.

Security problems go through [SECURITY.md](SECURITY.md), not a public issue.

## Working on the code

The extension is plain JavaScript with no build step. Load the folder with **Load unpacked** on your browser's extensions page, and click **Reload** on its card after each change.

See [For developers](README.md#9-for-developers) in the README for how the code is organised and how to run the tests.

Before opening a pull request:

1. Run `npm test` in `test/` and make sure everything passes. CI runs the same checks on your pull request. New code needs tests: the coverage check fails if coverage drops.
2. If you change `background.js` or how the popup talks to it, increase `STREAMLET_BUILD` in `title.js`.
3. Keep the extension free of tracking, remote code and new permissions unless they are truly needed, and explain any new permission in the README.
4. Update `CHANGELOG.md` under a new "Unreleased" heading.

## Making a release

1. Increase `version` in `manifest.json` and move the "Unreleased" notes in `CHANGELOG.md` under that version.
2. Run `scripts/package.sh`. It writes `dist/streamlet-lite.zip`.
3. Create a GitHub release named after the version (for example `v0.2.0`) and attach `dist/streamlet-lite.zip`. Keep the file name the same, so the README's download link keeps pointing at the newest version.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
