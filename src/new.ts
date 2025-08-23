import { DesktopConnector, startBrowserAgent } from "magnitude-core";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { createObjectCsvWriter } from "csv-writer";

const SEARX_URL = "https://search.rhscz.eu/";
const EMAIL = "tmp@.org";
const TEMAS = [
  "Adobe Quarterly",
  "newsletter",
  "Linux",
  "FPGA",
  "Impressora 3D",
];

const TARGET_PER_TOPIC = 3; // alvo por tema
const MAX_RESULTS_PER_QUERY = 5; // quantos links por página de resultados vamos extrair

const OUTPUT_CSV = "inscricoes_newsletters.csv";

const viewport = { width: 1280, height: 720 };

// Extensões úteis (bloqueio de anúncios/consentimento/captcha helpers)
const consentOMaticPath = path.resolve(
  "./extensao/consent-o-matic-v1.1.5-unpacked-release-chromium"
);
const AdGuardPath = path.resolve("./extensao/chrome-mv3");
const busterPath = path.resolve(
  "./extensao/buster_captcha_solver_for_humans-3.1.0-chrome"
);
const vimiumPath = path.resolve("./extensao/vimium-2.3");

// Funções Auxiliares
function normalizeDomain(u: string) {
  try {
    return new URL(u).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return u.toLowerCase();
  }
}

function skipFile(url: string) {
  try {
    const u = new URL(url);
    const ext = path.extname(u.pathname).toLowerCase();
    // Evita arquivos (pdf, csv, zip, imagens etc.)
    return [
      ".pdf",
      ".csv",
      ".zip",
      ".rar",
      ".7z",
      ".png",
      ".jpg",
      ".jpeg",
      ".gif",
      ".webp",
    ].includes(ext);
  } catch {
    return false;
  }
}

function ensureCsvHeader(file: string) {
  // Não é mais necessário criar o cabeçalho manualmente, csv-writer cuidará disso
}

async function appendCsv(file: string, domain: string) {
  const csvWriter = createObjectCsvWriter({
    path: file,
    header: [{ id: "domain", title: "domain" }],
    append: fs.existsSync(file), // Adiciona ao arquivo existente se ele já existir
  });

  await csvWriter.writeRecords([{ domain }]);
}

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

// Navega direto na URL de busca e extrai VISUALMENTE os links de inscrição
async function searchAndCollectNewsletterLinks(
  agent: any,
  topic: string,
  url: string
) {
  await agent.nav(url);

  const extracted = await agent.extract(
`You are viewing the SearXNG results page.
List up to ${MAX_RESULTS_PER_QUERY} links that are CLEAR newsletter subscription pages
for the topic "${topic}" (e.g., pages with an email field and a "Subscribe"/"Sign up" button).
Return full URLs (with http/https). Avoid articles, PDFs.
Don't overthink it, be direct.`,
    z.object({
      loop_values_TSoqt: z.array(z.string().url()).max(MAX_RESULTS_PER_QUERY),
    })
  );

  const links = (extracted.loop_values_TSoqt || []).filter((u: string) => !skipFile(u));
  return links;
}

// Localiza o formulário de newsletter na página
async function findNewsletterForm(agent: any, url: string, topic: string) {
  try {
    await agent.nav(url);

    // If the form wasn't found, scroll through the page
    let hasForm = false;
    let scrollAttempts = 0;
    const maxScrollAttempts = 5; // Limit scroll attempts

    while (scrollAttempts < maxScrollAttempts) {
      // Check again if there's a form
      hasForm = await agent
        .extract(
          "Is there a newsletter form on this page? Answer only with true or false.",
          z.boolean()
        )
        .catch(() => false);

      if (hasForm) {
        return true;
      }

      await agent.act(
        "Press the down arrow key on the desktop to scroll down the page."
      );

      scrollAttempts++;
    }

    return false;
  } catch (e) {
    return null;
  }
}

// Preenche o formulário de newsletter encontrado
async function fillNewsletterForm(agent: any, topic: string) {
  try {
    const hasForm = await findNewsletterForm(agent, url, topic);

    if (hasForm != true) {
      return {
        subscription_attempted: false,
        subscription_successful: false,
        blocked: false,
        error: true,
        confirmation_message: "",
        error_message: "Form not found after navigation",
      };
    }

    try {
      await agent.act("Press f key on desktop");

      // Encontrar o campo de email
      await agent.act(
        "Enter only the letter(s) from the yellow label in the email field."
      );

      const idEmail = await agent
        .extract(
          "Enter only the letter(s) from the yellow label in the email field.",
          z.object({
            letter: z.array(z.string()),
          })
        )
        .catch(() => false);

      if (!idEmail) {
        return {
          error: true,
        };
      }

      await agent.act(`Press key combination '${[idEmail].join("+")}'`);

      // Verifica se o campo foi focado
      const fieldFocused = await agent
        .extract(
          "Is an email input field currently focused? Answer only with true or false.",
          z.boolean()
        )
        .catch(() => false);

      if (fieldFocused) {
        console.log(`✓ Email field focused using Vimium hints`);

        // Digitar o email
        await agent.act("Type {email}", { data: { email: EMAIL } });

        // Submeter o formulário
        await agent.act("Press Enter to submit the form");

        return {
          subscription_attempted: true,
          subscription_successful: true,
          blocked: false,
          error: false,
          confirmation_message: "Email entered using Vimium",
          error_message: "",
        };
      }
    } catch (vimiumError) {
      console.log(`Vimium focus failed: ${vimiumError}`);
    }

    // Estratégia 2: Tentar métodos alternativos se Vimium falhar
    // (mantido como fallback)
    const focusStrategies = [
      "Click on the email input field for newsletter subscription",
      "Find and click the field labeled 'email', 'e-mail', or 'subscribe' for newsletter",
      "Click on the field with placeholder text like 'your email' or 'enter email'",
    ];

    let fieldFocused = false;
    for (let i = 0; i < focusStrategies.length && !fieldFocused; i++) {
      try {
        // Primeiro clique no campo de email
        await agent.act(focusStrategies[i]);

        // Verifica se o campo foi focado
        fieldFocused = await agent
          .extract(
            "Is an email input field currently focused? Answer only with true or false.",
            z.boolean()
          )
          .catch(() => false);

        if (fieldFocused) {
          console.log(`✓ Email field focused using strategy ${i + 1}`);
          break;
        }
      } catch (error) {
        console.log(`Focus strategy ${i + 1} failed: ${error.message}`);
      }
    }

    // Se não conseguiu focar no campo de email
    if (!fieldFocused) {
      try {
        // Última tentativa: navegar até o campo usando Tab
        await agent.act(
          "Press Tab key repeatedly until you reach the email field"
        );

        fieldFocused = await agent
          .extract(
            "Is an email input field currently focused? Answer only with true or false.",
            z.boolean()
          )
          .catch(() => false);
      } catch (tabError) {
        console.log(`Tab navigation failed: ${tabError.message}`);
      }
    }

    if (!fieldFocused) {
      return {
        subscription_attempted: false,
        subscription_successful: false,
        blocked: false,
        error: true,
        confirmation_message: "",
        error_message: "Could not focus email field after multiple attempts",
      };
    }

    // Agora que o campo está focado, digite o email
    try {
      // Digitar o email
      await agent.act("Type {email}", { data: { email: EMAIL } });

      // Submeter o formulário
      await agent.act(
        "Click the subscribe button or press Enter to submit the form"
      );
    } catch (inputError: any) {
      return {
        subscription_attempted: true,
        subscription_successful: false,
        blocked: false,
        error: true,
        confirmation_message: "",
        error_message: `Failed to enter email or submit form: ${inputError.message}`,
      };
    }

    // Verifica o resultado
    const result = await agent.extract(
      `Analyze the current screen after subscription attempt.
      
      Respond EXACTLY in this JSON format:
      {
        "subscription_successful": true/false,
        "blocked": true/false,
        "error": true/false,
        "confirmation_message": "message or empty",
        "error_message": "message or empty",
        "url": "current URL"
      }`,
      z.object({
        subscription_successful: z.boolean().default(false),
        blocked: z.boolean().default(false),
        error: z.boolean().default(false),
        confirmation_message: z.string().optional().default(""),
        error_message: z.string().optional().default(""),
        url: z.string().url().optional().default(url),
      })
    );

    return {
      ...result,
      subscription_attempted: true,
    };
  } catch (e: any) {
    return {
      subscription_attempted: true,
      subscription_successful: false,
      blocked: false,
      error: true,
      confirmation_message: "",
      error_message: e?.message ?? "unhandled exception",
    };
  }
}

// Função de Iteração
async function processTopic(
  agent: any,
  topic: string,
  email: string,
  seenDomains: Set<string>
) {
  let successesForTopic = 0;

  const query = buildSearxngUrl(SEARX_URL, `"newsletter" ${topic}`, {
    categories: ["general"],
    safeSearch: 2,
  });

  if (successesForTopic >= TARGET_PER_TOPIC) {
    return;
  }

  const links = await searchAndCollectNewsletterLinks(agent, topic, query);

  for (const link of links) {
    const domain = normalizeDomain(link);
    if (seenDomains.has(domain)) continue;

    const res = await fillNewsletterForm(agent, topic);
    const now = new Date().toISOString();

    // Salvar apenas o domínio
    await appendCsv(OUTPUT_CSV, domain);

    seenDomains.add(domain);

    if (res.subscription_successful) {
      successesForTopic += 1;
      if (successesForTopic >= TARGET_PER_TOPIC) break;
    }
  }
}

import { createAction } from "magnitude-core/dist/actions";

const disableNewTab = createAction({
  name: "browser:tab:new",
  description: "Disabled for this run",
  resolver: async () => {
    throw new Error("Abrir nova aba está desabilitado neste agente.");
  },
  render: () => "⊞ (blocked) open new tab",
});

const desktopKeyAction = createAction({
    name: 'desktop:key',
    description: "Press a key or key combination. Use '+' to combine keys (e.g., 'cmd+c', 'ctrl+shift+t')",
    schema: z.object({
        key: z.string().describe("Key to press (e.g., 'enter', 'tab', 'esc') or combination (e.g., 'cmd+c', 'ctrl+a', 'ctrl+shift+t')"),
    }),
    resolver: async ({ input: { key }, agent }) => {
        const desktop = agent.require(DesktopConnector);
        // Check if it's a key combination (contains +)
        if (key.includes('+')) {
            // Parse the combination and use hotkey
            const keys = key.split('+').map(k => k.trim());
            await desktop.getInterface().hotkey(keys);
        } else {
            // Single key press
            await desktop.getInterface().key(key);
        }
    },
    render: ({ key }) => {
        // Show differently based on whether it's a combination
        if (key.includes('+')) {
            return `⌨ hotkey ${key}`;
        }
        return `⌨ key '${key}'`;
    }
});

async function main() {
  ensureCsvHeader(OUTPUT_CSV);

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
    browser: {
      launchOptions: {
        args: [
          `--load-extension=${consentOMaticPath},${AdGuardPath},${busterPath},${vimiumPath}`,
          `--disable-extensions-except=${consentOMaticPath},${AdGuardPath},${busterPath},${vimiumPath}`,
          "--disable-features=Translate",
          "--block-new-web-contents",
          "--disable-popup-blocking",
        ],
      },
      contextOptions: {
        viewport: viewport,
      },
    },
    virtualScreenDimensions: viewport,
  });

  const seenDomains = new Set<string>();

  try {
    for (const tema of TEMAS) {
      console.log(`\nProcessando tópico: ${tema}`);
      await processTopic(agent, tema, EMAIL, seenDomains);
    }
  } finally {
    await agent.stop();
  }

  console.log(`\nConcluído. Resultados em: ${OUTPUT_CSV}\n`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
