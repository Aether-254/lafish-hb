// Writes .build/: a Worker for each judge in judges.json, and the dispatcher.
//   node apps/judges/build.mjs            build
//   node apps/judges/build.mjs --deploy   build and deploy them all
// Each judge.js is its author's, read from the public square and held to its
// sha256; it is not kept in this repository.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dirname;
const root = join(here, "../..");
const out = join(here, ".build");
const SQUARE = "https://hb.lafi.sh/api/judges/";
const read = (...path) => readFileSync(join(...path), "utf8");
const base = {
  compatibility_date: "2026-09-01",
  compatibility_flags: ["nodejs_compat"],
  workers_dev: false,
  preview_urls: false,
  no_bundle: true,
  find_additional_modules: true,
  observability: { enabled: true },
};

const judges = JSON.parse(read(here, "judges.json"));
const runtime = JSON.parse(
  read(root, "apps/api/src/judge/runtime.generated.json"),
);

const sha256Of = (text) => createHash("sha256").update(text).digest("hex");

/** A judge from the square (`id`) or, pinned, from its repository (`url`). */
async function codeOf({ id, url }) {
  const answer = await fetch(url ?? SQUARE + id);
  if (!answer.ok) throw new Error(`HTTP ${answer.status}`);
  return url ? answer.text() : (await answer.json()).judge.version.code;
}

const sources = await Promise.all(
  judges.map(async (judge) => {
    let code = await codeOf(judge);
    if (sha256Of(code) !== judge.sha256)
      throw new Error(
        `${judge.name} has a new version (${sha256Of(code)}): read it first`,
      );
    // A game this site runs itself: its own page and key.
    for (const [from, to] of Object.entries(judge.replace ?? {})) {
      if (code.split(from).length !== 2)
        throw new Error(`${judge.name}: ${from} is not there once`);
      code = code.replace(from, to);
    }
    return code;
  }),
);

rmSync(out, { recursive: true, force: true });
const write = (dir, files) => {
  mkdirSync(join(out, dir), { recursive: true });
  for (const [name, text] of Object.entries(files))
    writeFileSync(
      join(out, dir, name),
      typeof text === "string" ? text : JSON.stringify(text, null, 2),
    );
};
const binding = (name) => `JUDGE_${name.toUpperCase().replaceAll("-", "_")}`;

judges.forEach(({ name }, index) => {
  write(name, {
    ...runtime,
    "judge.js": sources[index],
    "outbound.mjs": read(here, "src/outbound.mjs"),
    "entry.mjs": read(here, "src/judge-worker.mjs"),
    "wrangler.json": {
      ...base,
      name: `hb-dev-judge-${name}`,
      main: "entry.mjs",
      rules: [{ type: "ESModule", globs: ["*.mjs", "*.js"] }],
      durable_objects: { bindings: [{ name: "JUDGE", class_name: "Judge" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Judge"] }],
      services: [
        {
          binding: "GATEWAY",
          service: "hb-dev-api",
          entrypoint: "JudgeOutbound",
        },
      ],
    },
  });
});
write("dispatcher", {
  "index.mjs": read(here, "src/dispatcher.mjs"),
  "judges.generated.json": judges.map(({ name }, index) => ({
    name,
    sha256: sha256Of(sources[index]),
    binding: binding(name),
  })),
  "wrangler.json": {
    ...base,
    no_bundle: false,
    find_additional_modules: false,
    name: "hb-dev-judges",
    main: "index.mjs",
    services: judges.map(({ name }) => ({
      binding: binding(name),
      service: `hb-dev-judge-${name}`,
    })),
  },
});

if (process.argv.includes("--deploy"))
  for (const name of [...judges.map((judge) => judge.name), "dispatcher"]) {
    const { status } = spawnSync(
      process.execPath,
      [join(root, "node_modules/wrangler/bin/wrangler.js"), "deploy"],
      { cwd: join(out, name), stdio: "inherit" },
    );
    if (status !== 0) throw new Error(`${name} was not deployed`);
  }
