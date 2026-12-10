# xterm.js (vendored)

The side pane's terminal tabs (`web/side-terminal.js`) draw the terminal with xterm.js. The files are copied here unchanged
from the npm registry, so the window needs no build step and `package.json` gains no dependency. The server serves them as
`/vendor/xterm/…` (`pageAssets` in `src/server/live-view.js`); the page loads them the first time a terminal tab opens.

| File here | Package | Version | File in the package |
|---|---|---|---|
| `xterm.js` | `@xterm/xterm` | 6.0.0 | `lib/xterm.js` |
| `xterm.css` | `@xterm/xterm` | 6.0.0 | `css/xterm.css` |
| `addon-fit.js` | `@xterm/addon-fit` | 0.11.0 | `lib/addon-fit.js` |
| `LICENSE` | `@xterm/xterm` | 6.0.0 | `LICENSE` |
| `LICENSE-addon-fit` | `@xterm/addon-fit` | 0.11.0 | `LICENSE` |

Sources (both MIT, https://github.com/xtermjs/xterm.js):

- https://registry.npmjs.org/@xterm/xterm/-/xterm-6.0.0.tgz
  integrity `sha512-TQwDdQGtwwDt+2cgKDLn0IRaSxYu1tSUjgKarSDkUM0ZNiSRXFpjxEsvc/Zgc5kq5omJ+V0a8/kIM2WD3sMOYg==`
- https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.11.0.tgz
  integrity `sha512-jYcgT6xtVYhnhgxh3QgYDnnNMYTcf8ElbxxFzX0IZo+vabQqSPAjC3c1wJrKB5E19VwQei89QCiZZP86DCPF7g==`

The SHA-256 of each copied file is below, so a changed copy can be told apart:

- `addon-fit.js` ba3ea256ce0620a0992a197d6c9baea64823fc93d8da07a9e366ca9943c18527
- `LICENSE` b569f629d00f2626a8100df2a1798210535621e42164dfd426a6fe5aac7b0ccd
- `LICENSE-addon-fit` e256f01188af527e4d06d21d06fbf785ae9c50d4b328bf03cbe0ba7f0aa4228f
- `xterm.css` 854a7c0fb70e8b1a083c16797ab827299fb18744f5ad34f227b48337e33293c6
- `xterm.js` 14903579ff54664cd72f8e8699e6961a6272c21863ec1c3b118cdc8af5d4a972

To update: download the two packages with `npm pack @xterm/xterm@<version> @xterm/addon-fit@<version> --ignore-scripts` into an
empty folder, check the integrity against `npm view <package>@<version> dist.integrity`, unpack them with `tar -xzf`, copy the
files listed above, and change the versions, integrity values and hashes here. The terminal's colours are not in these files:
`web/side-terminal.js` reads them from the theme's variables (`web/chat-ui.css`).
