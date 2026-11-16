import { homedir, platform } from "node:os";
import { join } from "node:path";

export function configDir(): string {
  if (platform() === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Doroko");
  if (platform() === "darwin") return join(homedir(), "Library", "Application Support", "Doroko");
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "doroko");
}
export const configPath = () => join(configDir(), "config.json");
