import { chromium } from "playwright";
import { startBrowserAgent, type RenderableContent } from "magnitude-core";
import path from "node:path";
import { rm } from "node:fs/promises";
import { z } from "zod";

const SEARX_URL = "https://search.rhscz.eu";
const TEMAS = ["Adobe Quarterly", "", "Linux", "FPGA", "Impressora 3D"];

const userDataDir = path.resolve("./profile-chrome");
rm(userDataDir, { recursive: true, force: true });
const cdpPort = 9222;
const cdpHost = "127.0.0.1";

const viewport = { width: 1280, height: 720 };

// Extensões úteis
//const consentOMaticPath = path.resolve("./extensao/consent-o-matic-v1.1.5-unpacked-release-chromium");
//const AdGuardPath = path.resolve("./extensao/chrome-mv3");
//const uBlockPath = path.resolve("./extensao/uBlock0.chromium");
const busterPath = path.resolve(
  "./extensao/buster_captcha_solver_for_humans-3.1.0-chrome"
);
const vimiumPath = path.resolve("./extensao/vimium-2.3");

import { createAction } from "magnitude-core/dist/actions";

const disableNewTab = createAction({
  name: "browser:tab:new",
  description: "Disabled for this run",
  resolver: async (): Promise<RenderableContent> => {
    throw new Error("Abrir nova aba está desabilitado neste agente.");
  },
  render: () => "⊞ (blocked) open new tab",
});

function buildSearxngUrl(
  base: string,
  q: string,
  opts: {
    categories?: string[]; // ex.: ["news"]
    language?: string; // ex.: "pt-BR"
    safeSearch?: 0 | 1 | 2;
  }
) {
  const params = new URLSearchParams();
  params.set("q", q);
  if (opts.language) params.set("language", opts.language);
  if (opts.categories && opts.categories.length) {
    for (const c of opts.categories) params.append("categories", c);
  }
  if (opts.safeSearch !== undefined)
    params.set("safesearch", String(opts.safeSearch));
  return `${base}/search?${params.toString()}`;
}

async function main() {
  const browserContext = await chromium.launchPersistentContext(userDataDir, {
    channel: "chromium",
    headless: false,
    args: [
      `--load-extension=${busterPath},${vimiumPath}`,
      `--disable-extensions-except=${busterPath},${vimiumPath}`,
      "--disable-features=Translate",
      "--disable-popup-blocking",
      "--enable-dev-mode",
      `--remote-debugging-address=${cdpHost}`,
      `--remote-debugging-port=${cdpPort}`,
    ],
    viewport: viewport,
  });

  const agent = await startBrowserAgent({
    url: SEARX_URL,
    actions: [disableNewTab],
    narrate: true,
    llm: {
      provider: "openai-generic",
      options: {
        baseUrl: "https://094558dfec31.ngrok-free.app/v1", //"http://localhost:1234/v1",
        model: "ui-tars-1.5-7b-idm-full-sft",
      },
    },
    browser: { cdp: `http://${cdpHost}:${cdpPort}` },
    virtualScreenDimensions: viewport,
  });

  try {
    // Para cada tema, faz uma busca e abre o primeiro link
    for (const theme of TEMAS) {
      console.log(`\nBuscando por: "${theme}"`);

      // Faz a busca no SearXNG
      const url = buildSearxngUrl(SEARX_URL, `"newsletter" ${theme}`, {
        categories: ["general"],
        safeSearch: 2,
      });

      let url_newsletter = url;
      let old_label_of_theme_letters="";

      await agent.nav(url);

      for (let index = 0; index < 3 && url_newsletter == url; index++) {
        await agent.page.keyboard.press("f");

        const VALID_HINT_CHARS = "acdefghjklmpsw"; // conjunto padrão do Vimium
        const KEYSET = VALID_HINT_CHARS.toUpperCase().split("");
        const Key = z.enum(KEYSET as [string, ...string[]]);

        try {
          const id_vim = await agent.extract(
            `${old_label_of_theme_letters}On the page, each link has a yellow label. These labels are composed of one or two letters from this set "${VALID_HINT_CHARS.toUpperCase()}".
Find a yellow label related to "newsletter ${theme}" and return it as a JSON array containing only the keyboard keys for that first yellow label related to the newsletter, separating the JSON keyboard keys with commas, with only one key for each item.`,
            z.object({
              label_of_theme_letters: z.array(Key).min(1).max(2),
            })
          );

          for (const c of id_vim.label_of_theme_letters) {
            await agent.page.keyboard.press(c.toLowerCase());
          }

          url_newsletter = await agent.page.url();

          old_label_of_theme_letters = `this label ${JSON.stringify(id_vim)} is not the correct one.\n`

          console.log("url_newsletter", url_newsletter);

        } catch (error) {
          console.log("error", error);
          return { error: true };
        }
      }
    }

    console.log("\nProcesso concluído com sucesso!");
  } finally {
    await agent.stop();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
