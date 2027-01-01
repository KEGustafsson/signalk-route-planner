import { execSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const ROOT = path.resolve(__dirname, "..");

interface Packed {
  files: { path: string }[];
}

/**
 * The files `npm pack` would publish. The plugin registry runs the tests with
 * a read-only home, where npm cannot write its cache, so it gets its own.
 */
function packedFiles(): string[] {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "planner-npm-cache-"));
  try {
    const out = execSync("npm pack --dry-run --json --ignore-scripts", {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, npm_config_cache: cache }
    });
    // A list of packages up to npm 11, an object by package name from npm 12.
    const [pkg] = Object.values(JSON.parse(out) as Record<string, Packed>);
    return (pkg?.files ?? []).map((f) => f.path);
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

describe("published package", () => {
  const packed = packedFiles();

  test("ships the panel pages and the changelog, and no source, test or script", () => {
    for (const f of [
      "public/panel.html",
      "public/panel.js",
      "public/planner-shared.js",
      "public/selectedleg-style.json",
      "CHANGELOG.md"
    ]) {
      expect(packed).toContain(f);
    }
    expect(packed.filter((f) => /^(src|scripts|__tests__|\.claude)\//.test(f))).toEqual([]);
  });

  // The App Store loads screenshots and README images from the published tarball.
  test("ships every App Store screenshot and README image", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
      signalk?: { screenshots?: string[] };
    };
    const shots = pkg.signalk?.screenshots ?? [];
    const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    const images = [...readme.matchAll(/!\[[^\]]*\]\((?!https?:)([^)\s]+)\)/g)].map((m) => m[1]);
    expect(shots.length).toBeGreaterThan(0);
    const missing = [...shots, ...images]
      .map((f) => path.posix.normalize(String(f)))
      .filter((f) => !packed.includes(f));
    expect(missing).toEqual([]);
  });
});
