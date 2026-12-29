# X Image Arrow Click Guard

A Chrome extension that prevents accidentally clicking on an image when rapidly clicking the left/right arrows for viewing images on the X (Twitter) timeline.

## Installation

This extension consists only of a content script and requires no build step, so load it as an unpacked extension.

1. Clone this repository, or download the source into any directory.
2. Open `chrome://extensions` in Chrome.
3. Enable "Developer mode" using the toggle in the top-right corner.
4. Click "Load unpacked" and select the directory containing the source.
5. Open X (`https://x.com`); the content script is injected and runs automatically.

If you modify the code, reload the extension from `chrome://extensions`.

## Limitations

This extension relies on X's DOM structure. It may stop working if X updates and changes its DOM structure.
It was also built based on the Japanese version of the DOM, so it may not work well in other regions.

## Development

The code uses ESLint for static analysis and Prettier for formatting (requires Node.js).

```sh
npm install           # install dev dependencies
npm run lint          # run ESLint
npm run lint:fix      # auto-fix ESLint problems
npm run format        # format with Prettier
npm run format:check  # check formatting (for CI)
```

## License

This project is released under the [MIT License](LICENSE).

---

_Note: This document was produced using machine translation._
