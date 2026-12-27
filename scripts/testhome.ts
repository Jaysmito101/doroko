// Runs before every test file (bunfig.toml): the whole test process gets a throwaway config folder. Test files switch to their own
// and switch back when they finish, but Doroko saves a moment late, so a save can land after that. It must never land in a real install.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "doroko-test-"));
process.env.LOCALAPPDATA = home; process.env.XDG_CONFIG_HOME = home;
if (process.platform === "darwin") process.env.HOME = home; // configDir() goes by the home folder there
process.on("exit", () => { try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } });
