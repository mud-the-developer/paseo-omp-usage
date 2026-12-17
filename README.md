# paseo-omp-usage

[한국어](README.ko.md)

A [Paseo](https://paseo.sh) plugin for [Oh My Pi](https://github.com/can1357/oh-my-pi) (`omp`) usage. Paseo 0.20 lists each OMP login on its own. This plugin adds the parts it leaves out.

| Adds | What you see |
| --- | --- |
| Combined cards | With two or more logins, `Codex (OMP)` and `Claude (OMP)` show an `All N logins` card: the average use across the logins, and the soonest reset. |
| Antigravity card | `Antigravity (OMP)` lists each quota once. Paseo's own card repeats a shared quota for every model. |
| Codex saved resets | A settings screen lists every Codex login with its number of saved resets and the next expiry, soonest first, and uses one after you confirm. |

## Install

Plugins are trusted code with no sandbox. Read the source before you install it.

```sh
paseo plugin install git:mud-the-developer/paseo-omp-usage
paseo plugin ls
```

Requirements:

- Paseo 0.20.1 or later, with plugins enabled on the daemon.
- `omp` on the daemon's command path, logged in to the vendors you want to see. The plugin starts `omp` without a shell, so on Windows it needs an `omp.exe`, not only an `omp.cmd` shim.

## Use

- **Usage list and sidebar.** The cards appear in Paseo's usage list. Pin a combined window to the sidebar from there.
- **Hide the duplicate Antigravity card.** Paseo's own `Oh My Pi` source still shows its Antigravity card. Hide that card in the app's usage menu.
- **Saved resets.** Open the Command Center and choose "Use a Codex saved reset", or open Settings > Plugins and the settings of `OMP usage`. Using a reset cannot be undone.

## How the combined card adds up

Windows of the same length are one window. A separately counted quota, such as Claude's Fable weekly limit, keeps its own. Each login counts once per window, with its highest use. The card shows the average over the logins that report the window. Paseo rounds it, so a shown 100% can still leave a login with a little quota. The card's `How it adds up` detail names any window that fewer logins report.

## Data

The daemon runs `omp usage --json`, reusing a result for up to a minute, and `omp usage reset` for saved resets. Paseo keeps its own copy of a report for some minutes more. The plugin reads no credential file and contacts no vendor itself. What it reads, account labels included, goes to the Paseo apps connected to the daemon.

## Develop

Use Node.js 22.13 or a supported newer release (24.3+ recommended) for the development tools.

```sh
npm install
npm run typecheck
npm test
paseo plugin install "$PWD" --id omp-usage
paseo plugin reload omp-usage
```

## License

MIT. The icons in `icons/` are copies of the ones Paseo ships; see [icons/LICENSE.paseo.txt](icons/LICENSE.paseo.txt).
