import { startBrowserAgent } from "magnitude-core";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { createObjectCsvWriter } from "csv-writer";

const SEARX_URL = "https://search.rhscz.eu/";
const EMAIL = "tmp@";
const TEMAS = ["newsletter", "Linux", "FPGA", "Impressora 3D"];

const TARGET_PER_TOPIC = 3; // alvo por tema
const MAX_QUERIES_PER_TOPIC = 5; // quantas buscas "newsletter {tema}" tentaremos
const MAX_RESULTS_PER_QUERY = 5; // quantos links por página de resultados vamos extrair

const OUTPUT_CSV = "inscricoes_newsletters.csv";

// Extensões úteis (bloqueio de anúncios/consentimento/captcha helpers)
const consentOMaticPath = path.resolve(
  "./extensao/consent-o-matic-v1.1.5-unpacked-release-chromium"
);
const AdGuardPath = path.resolve("./extensao/chrome-mv3");
const busterPath = path.resolve(
  "./extensao/buster_captcha_solver_for_humans-3.1.0-chrome"
);
const vimiumPath = path.resolve("./extensao/vimium-2.3");

// Prompts
const EXTRACTION_PROMPT = (topic: string) => `
You are viewing the SearXNG results page.
List up to ${MAX_RESULTS_PER_QUERY} links that are CLEAR newsletter subscription pages
for the topic "${topic}" (e.g., pages with an email field and a "Subscribe"/"Sign up" button).
Return full URLs (with http/https). Avoid articles, PDFs.
Don't overthink it, be direct.`;

// Schemas Zod
const LoopValuesSchema = z.object({
  loop_values_TSoqt: z.array(z.string().url()).max(MAX_RESULTS_PER_QUERY),
});

const FormDetectionResultSchema = z.object({
  url: z.string().url(),
  hasForm: z.boolean(),
  formFound: z.boolean(),
  error: z.boolean(),
  errorMessage: z.string().default(""),
});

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

// Funções de Navegação e Extração
function buildSearchUrl(query: string) {
  const base = SEARX_URL.replace(/\/$/, "");
  return `${base}/search?q=${encodeURIComponent(query)}&categories=general`;
}

// Gera queries de busca usando o LLM local
async function generateSearchQueries(
  agent: any,
  topic: string,
  count: number = MAX_QUERIES_PER_TOPIC
) {
  try {
    const queries = await agent.query(
      `Generate ${count} different search queries to find newsletters about "${topic}". ` +
        `Each query should be specific and include the word "newsletter". ` +
        `Return as an array of strings.`,
      z.array(z.string())
    );
    return queries.slice(0, count);
  } catch (e) {
    console.warn(`Failed to generate queries for "${topic}", using default`);
    return Array.from(
      { length: count },
      (_, i) => `newsletter ${topic} ${i + 1}`
    );
  }
}

// Analisa o título da página para determinar se é relevante para o tema
async function isPageRelevant(agent: any, topic: string) {
  try {
    const isRelevant = await agent.query(
      `Is the current page title "${topic}" relevant to the topic "${topic}"? ` +
        `Consider pages that contain keywords related to the topic. ` +
        `Answer only with true or false.`,
      z.boolean()
    );
    return isRelevant;
  } catch (e) {
    console.warn(`Failed to check page relevance for "${topic}"`);
    return false;
  }
}

// Navega direto na URL de busca e extrai VISUALMENTE os links de inscrição
async function searchAndCollectNewsletterLinks(
  agent: any,
  topic: string,
  query: string
) {
  const url = buildSearchUrl(query);
  await agent.nav(url);

  const extractionPrompt = EXTRACTION_PROMPT(topic);
  const extracted = await agent.extract(extractionPrompt, LoopValuesSchema);

  const links = (extracted.loop_values_TSoqt || [])
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//i.test(u))
    .filter((u) => !skipFile(u));

  return links;
}

// Localiza o formulário de newsletter na página
async function findNewsletterForm(agent: any, url: string, topic: string) {
  try {
    await agent.nav(url);

    // Check if the page is relevant to the topic before continuing
    const isRelevant = await isPageRelevant(agent, topic);
    if (!isRelevant) {
      return {
        url,
        hasForm: false,
        formFound: false,
        error: true,
        errorMessage: "Page is not relevant to the topic",
      };
    }

    // Check if the page contains a newsletter form
    let hasForm = await agent.extract(
      "Is there a newsletter form on this page? Answer only with true or false.",
      z.boolean()
    );

    // If the form wasn't found, scroll through the page
    let scrollAttempts = 0;
    const maxScrollAttempts = 5; // Limit scroll attempts

    while (!hasForm && scrollAttempts < maxScrollAttempts) {
      // Get current visible content at the bottom for comparison
      const currentBottomContent = await agent
        .extract(
          "What is the visible text at the very bottom of the current viewport? Be concise.",
          z.string()
        )
        .catch(() => "unknown");

      // Flag to track if scrolling was successful
      let scrollSuccess = false;

      // Use Vimium to scroll down
      try {
        await agent.act("Press 'j' to scroll down the page");

        // Check if scroll actually happened
        const newBottomContent = await agent
          .extract(
            "What is the visible text at the very bottom of the current viewport? Be concise.",
            z.string()
          )
          .catch(() => "unknown");

        if (newBottomContent !== currentBottomContent) {
          scrollSuccess = true;
          console.log(`✓ Scrolled successfully with Vimium (j key)`);
        }
      } catch (e) {
        console.log(`✗ Failed Vimium scroll: ${e.message}`);
      }

      // If no method succeeded, we can't scroll further
      if (!scrollSuccess) {
        console.log("All scroll methods failed, cannot continue scrolling");
        break;
      }

      scrollAttempts++;

      // Check again if there's a form
      hasForm = await agent
        .extract(
          "Is there a newsletter form on this page? Answer only with true or false.",
          z.boolean()
        )
        .catch(() => false);

      // Check if we've reached the end of the page
      const pageEndReached = await agent
        .extract(
          "Have you reached the end of the page? Answer only with true or false.",
          z.boolean()
        )
        .catch(() => false);

      if (pageEndReached) {
        console.log("✓ Reached end of page");
        break;
      }
    }

    // If still no form found, return appropriate result
    if (!hasForm) {
      return {
        url,
        hasForm: false,
        formFound: false,
        error: true,
        errorMessage: "Form not found after scrolling",
      };
    }

    return {
      url,
      hasForm,
      formFound: true,
      error: false,
      errorMessage: "",
    };
  } catch (e: any) {
    return {
      url,
      hasForm: false,
      formFound: false,
      error: true,
      errorMessage: e?.message ?? "unhandled exception",
    };
  }
}

// Preenche o formulário de newsletter encontrado
async function fillNewsletterForm(agent: any, url: string, email: string) {
  try {
    await agent.nav(url);

    // Verifica se o formulário está presente
    const hasForm = await agent.extract(
      "Is the newsletter subscription form visible on this page? Answer only with true or false.",
      z.boolean()
    ).catch(() => false);

    if (!hasForm) {
      return {
        url,
        subscription_attempted: false,
        subscription_successful: false,
        blocked: false,
        error: true,
        confirmation_message: "",
        error_message: "Form not found after navigation",
      };
    }

    // Estratégia 1: Usar Vimium para focar no campo de email
    try {
      // Pressionar 'f' para ativar os hints
      await agent.act("Press 'f' to activate hints for clickable elements");
      
      // Encontrar e clicar no hint do campo de email
      await agent.act("Type the hint letters for the email input field");
      
      // Verifica se o campo foi focado
      const fieldFocused = await agent.extract(
        "Is an email input field currently focused? Answer only with true or false.",
        z.boolean()
      ).catch(() => false);
      
      if (fieldFocused) {
        console.log(`✓ Email field focused using Vimium hints`);
                
        // Digitar o email
        await agent.act("Type {email}", { data: { email: EMAIL } });
        
        // Submeter o formulário
        await agent.act("Press Enter to submit the form");
        
        return {
          url,
          subscription_attempted: true,
          subscription_successful: true,
          blocked: false,
          error: false,
          confirmation_message: "Email entered using Vimium",
          error_message: ""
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
      "Click on the field with placeholder text like 'your email' or 'enter email'"
    ];

    let fieldFocused = false;
    for (let i = 0; i < focusStrategies.length && !fieldFocused; i++) {
      try {
        // Primeiro clique no campo de email
        await agent.act(focusStrategies[i]);
        
        // Verifica se o campo foi focado
        fieldFocused = await agent.extract(
          "Is an email input field currently focused? Answer only with true or false.",
          z.boolean()
        ).catch(() => false);
        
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
        await agent.act("Press Tab key repeatedly until you reach the email field");
        
        fieldFocused = await agent.extract(
          "Is an email input field currently focused? Answer only with true or false.",
          z.boolean()
        ).catch(() => false);
      } catch (tabError) {
        console.log(`Tab navigation failed: ${tabError.message}`);
      }
    }

    if (!fieldFocused) {
      return {
        url,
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
      await agent.act("Click the subscribe button or press Enter to submit the form");
    } catch (inputError: any) {
      return {
        url,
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
        url: z.string().url().optional().default(url)
      })
    );

    return {
      ...result,
      subscription_attempted: true,
      url: url
    };
  } catch (e: any) {
    return {
      url,
      subscription_attempted: true,
      subscription_successful: false,
      blocked: false,
      error: true,
      confirmation_message: "",
      error_message: e?.message ?? "unhandled exception",
    };
  }
}

// Tenta assinar na página (visual) e extrai o resultado (visual)
async function subscribeOnPage(
  agent: any,
  url: string,
  email: string,
  topic: string
) {
  try {
    // Primeiro, tentar encontrar o formulário
    const formResult = await findNewsletterForm(agent, url, topic);

    if (!formResult.formFound || formResult.error) {
      return {
        url,
        subscription_attempted: false,
        subscription_successful: false,
        blocked: false,
        error: true,
        confirmation_message: "",
        error_message: formResult.errorMessage || "Form not found",
      };
    }

    if (!formResult.hasForm) {
      return {
        url,
        subscription_attempted: false,
        subscription_successful: false,
        blocked: false,
        error: true,
        confirmation_message: "",
        error_message: "No newsletter form identified",
      };
    }

    // Se o formulário foi encontrado, preencher o formulário
    return await fillNewsletterForm(agent, url, email);
  } catch (e: any) {
    return {
      url,
      subscription_attempted: false,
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

  // Gerar queries de busca usando o LLM local
  const searchQueries = await generateSearchQueries(
    agent,
    topic,
    MAX_QUERIES_PER_TOPIC
  );

  for (const query of searchQueries) {
    if (successesForTopic >= TARGET_PER_TOPIC) break;

    const links = await searchAndCollectNewsletterLinks(agent, topic, query);

    for (const link of links) {
      const domain = normalizeDomain(link);
      if (seenDomains.has(domain)) continue;

      const res = await subscribeOnPage(agent, link, email, topic);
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
}

import { createAction } from "magnitude-core/dist/actions"; // ou apenas "magnitude-core", conforme sua build

const disableNewTab = createAction({
  name: "browser:tab:new",
  description: "Disabled for this run",
  resolver: async () => {
    throw new Error("Abrir nova aba está desabilitado neste agente.");
  },
  render: () => "⊞ (blocked) open new tab",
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
        viewport: { width: 1280, height: 720 },
      },
    },
    virtualScreenDimensions: { width: 1280, height: 720 },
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
