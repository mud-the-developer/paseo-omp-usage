import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SavedResets } from "./client/saved-resets";

// Paseo's usage list takes no plugin buttons, so spending a saved reset lives on a settings
// screen, which the command center also opens.
export default function contribute(client: PluginClientContext) {
  const screen = client.addSettingsScreen({ id: "saved-resets", title: "Codex saved resets", icon: "RotateCcw", Component: SavedResets });
  const command = client.addCommandCenterItem({
    id: "spend-saved-reset",
    title: "Use a Codex saved reset",
    icon: "RotateCcw",
    context: "global",
    onSelect: ({ openSettings }) => openSettings("saved-resets"),
  });
  return () => {
    command();
    screen();
  };
}
