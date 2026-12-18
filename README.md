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

The list expires after one minute. Refresh if counts, status, ID or expiry disagree. A missing expiry is allowed but never recommended. Before spending, the plugin checks the list again, including both the saved and usable counts. If the result is unknown, check usage before trying again. Completed results remain readable for at least ten minutes while the plugin runs; a later completion removes older results.

## How the combined card adds up

Like OMP's capacity summary, the card groups windows by duration, or by window ID or name if no duration is reported. Separate tiers and named Codex meters keep their own windows. A shared quota can span multiple periods. The individual Antigravity summary follows OMP's first valid tier unless you pin other windows. A malformed tier appears separately as “Unknown tier” and stays out of the default summary.

The plugin identifies a login by provider and credential number, not email. It does not assume one report per login or identical readings for a shared quota. Repeated or conflicting reports are flagged. Each login contributes its highest usage per window; ties use the earliest known reset. The card shows the earliest recovery among contributors and averages only reported values. `How it adds up` names partial windows. No reading means unknown, not zero or unlimited. An invalid reset time does not erase usage. Fractions must be between 0 and 1; absolute use above a reported allowance can exceed 100%. Paseo rounds percentages, so 100% can still leave a little quota.

## Data

The daemon runs `omp usage --json` for usage and `omp usage reset` for saved resets. Ordinary checks reuse a success for one minute. A failure shows the last successful check and the next check time instead of showing old usage. There is no automatic retry. **Refresh** on the saved resets screen bypasses the wait and joins any check in progress. Paseo can keep its own copy longer. The plugin reads no credential file and contacts no vendor itself. What it reads, account labels included, goes to the Paseo apps connected to the daemon.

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
