// 矿洞夺宝's own service for hb-dev (https://kddb.hb-dev.abnt.it), from
// LeUKi/kddb (MIT) at one commit, with this site's addresses. Its judge is
// in apps/judges/judges.json, with the public half of CLAIM_KEY.
//   node apps/games/kddb/build.mjs                          build
//   node apps/games/kddb/build.mjs --deploy <secrets.json>  and deploy
// The secrets: CLAIM_KEY (a private P-256 JWK) and TICKET_KEY (random).
import { execSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const COMMIT = "bacc20390158a68449c9a9ca69cfcef42994e34c";
const root = join(import.meta.dirname, "../../..");
const source = join(import.meta.dirname, ".build");
const game = join(source, "game");
const front = join(source, "page/frontend");
const run = (command, cwd) => execSync(command, { cwd, stdio: "inherit" });

if (!existsSync(join(source, ".git")))
  run(`git clone https://github.com/LeUKi/kddb.git "${source}"`, root);
run(`git checkout --quiet ${COMMIT}`, source);
if (!existsSync(join(front, "node_modules"))) run("npm ci", front);
// Minecraft's textures and sounds are not in its repository: its own script
// fetches them and checks each against its manifest.
run("node scripts/minecraft-assets.mjs", source);
run("npx vite build --config vite.v3.config.ts --mode site", front);
// Only v3: no 红包 here opens the page before it.
rmSync(join(game, "dist"), { recursive: true, force: true });
mkdirSync(join(game, "dist"));
cpSync(join(front, "dist-v3"), join(game, "dist/v3"), { recursive: true });

const object = (name, class_name) => ({ name, class_name });
writeFileSync(
  join(game, "wrangler.hb-dev.json"),
  JSON.stringify(
    {
      name: "hb-dev-kddb",
      main: "worker/index.mjs",
      compatibility_date: "2026-10-01",
      // It reads the 红包 from hb-dev.abnt.it, on the same zone.
      compatibility_flags: ["global_fetch_strictly_public"],
      workers_dev: false,
      preview_urls: false,
      routes: [{ pattern: "kddb.hb-dev.abnt.it", custom_domain: true }],
      assets: {
        directory: "./dist",
        binding: "ASSETS",
        not_found_handling: "none",
        run_worker_first: ["/v3/api/*", "/v3", "/v3/"],
      },
      durable_objects: {
        bindings: [
          object("MINE", "MineObject"),
          object("PRESENCE", "PresenceObject"),
        ],
      },
      migrations: [
        { tag: "v1", new_sqlite_classes: ["MineObject", "PresenceObject"] },
      ],
      observability: { enabled: true },
      vars: {
        HB_ORIGIN: "https://hb-dev.abnt.it",
        PAGE_ORIGIN: "https://kddb.hb-dev.abnt.it",
        // hb-dev's 判定器; its first version was the production game's.
        JUDGE_ID: "4a3817d6-1a94-48be-a6f3-92d325582d5c",
        MIN_JUDGE_VERSION: "2",
        CLAIM_KID: "k1",
      },
    },
    null,
    2,
  ),
);

const at = process.argv.indexOf("--deploy");
if (at > 0) {
  const secrets = resolve(process.argv[at + 1]);
  const { status } = spawnSync(
    process.execPath,
    [
      join(root, "node_modules/wrangler/bin/wrangler.js"),
      "deploy",
      "-c",
      "wrangler.hb-dev.json",
      "--secrets-file",
      secrets,
    ],
    { cwd: game, stdio: "inherit" },
  );
  process.exitCode = status ?? 1;
}
