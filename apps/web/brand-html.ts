import type { Plugin } from "vite";
import { brandHtmlReplacements } from "./src/lib/brand.ts";
import { pageMetaBlock, pageMetaHtml, siteMeta } from "./src/lib/page-meta.ts";
import { siteMoveScript } from "./src/lib/site-move.ts";

/**
 * Fills index.html's brand placeholders (favicon and the boot loader's
 * mark) from src/lib/brand.ts, its title and link-preview lines from
 * src/lib/page-meta.ts (the site's; the web Worker writes each page's in
 * their place), and its redirect away from an old address from
 * src/lib/site-move.ts.
 */
const TEST_SITE_BAR = `<nav aria-label="测试站" style="position:fixed;left:8px;bottom:8px;z-index:60;padding:4px 10px;border-radius:999px;background:#1c1917;color:#fff;font:12px/1.5 system-ui">测试站 · <a href="/api/dev/faucet" style="color:inherit">水龙头</a> · <a href="https://github.com/Aether-254/lafish-hb/tree/hb-dev" style="color:inherit">源码</a></nav>`;

/** hb-dev: every link and word about Credit 站 is about its mock (apps/credit). */
export function mockCreditPlugin(): Plugin {
  return {
    name: "hb-mock-credit",
    enforce: "pre",
    transform(code, id) {
      return /\/src\/.*\.tsx?$/.test(id) && code.includes("credit.linux.do")
        ? code.replaceAll("credit.linux.do", "credit.hb-dev.abnt.it")
        : null;
    },
  };
}

/** `testSite` (hb-dev) adds a bar with the faucet and this build's source. */
export function brandHtmlPlugin(testSite = false): Plugin {
  return {
    name: "hb-brand-html",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        let result = html;
        for (const [placeholder, value] of Object.entries({
          ...brandHtmlReplacements(),
          "<!--page-meta-->": pageMetaBlock(pageMetaHtml(siteMeta)),
          "<!--site-move-->": siteMoveScript(),
        }))
          result = result.replaceAll(placeholder, value);
        return testSite
          ? result.replace("</body>", `${TEST_SITE_BAR}</body>`)
          : result;
      },
    },
  };
}
