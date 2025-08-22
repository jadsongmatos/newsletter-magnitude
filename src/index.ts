import { startBrowserAgent } from "magnitude-core";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { createObjectCsvWriter } from "csv-writer";

const SEARX_URL = "https://search.rhscz.eu/";
const EMAIL = "tmp@teste.com";
const TEMAS = ["newsletter", "Linux", "FPGA", "Impressora 3D"];

const TARGET_PER_TOPIC = 3; // alvo por tema
const MAX_QUERIES_PER_TOPIC = 5; // quantas buscas “newsletter {tema}” tentaremos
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

// Prompts
const EXTRACTION_PROMPT = (topic: string) => `
Você está vendo a página de resultados do SearXNG.
Liste no máximo ${MAX_RESULTS_PER_QUERY} links que sejam páginas CLARAS de assinatura de newsletter
para o tema "${topic}" (ex.: páginas com campo de e-mail e botão "Subscribe"/"Sign up").
Retorne URLs completos (com http/https). Evite artigos, PDFs.
Não pense muito para responder sejá direto.`;

// Schemas Zod
const LoopValuesSchema = z.object({
  loop_values_TSoqt: z.array(z.string().url()).max(MAX_RESULTS_PER_QUERY)
});

const SubscriptionResultSchema = z.object({
  url: z.string().url().optional().default(""),
  subscription_attempted: z.boolean().default(true),
  subscription_successful: z.boolean().default(false),
  blocked: z.boolean().default(false),
  error: z.boolean().default(false),
  confirmation_message: z.string().optional().default(""),
  error_message: z.string().optional().default(""),
  formQuality: z.number().default(0),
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
      `Gere ${count} queries de busca diferentes para encontrar newsletters sobre "${topic}". ` +
        `Cada query deve ser específica e incluir a palavra "newsletter". ` +
        `Retorne como um array de strings.`,
      z.array(z.string())
    );
    return queries.slice(0, count);
  } catch (e) {
    console.warn(`Falha ao gerar queries para "${topic}", usando padrão`);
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
      `O título da página atual "${topic}" é relevante para o tema "${topic}"? ` +
        `Considere páginas que contenham palavras-chave relacionadas ao tema. ` +
        `Responda apenas com true ou false.`,
      z.boolean()
    );
    return isRelevant;
  } catch (e) {
    console.warn(`Falha ao verificar relevância da página para "${topic}"`);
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

    // Verificar se a página é relevante para o tema antes de continuar
    const isRelevant = await isPageRelevant(agent, topic);
    if (!isRelevant) {
      return {
        url,
        hasForm: false,
        formFound: false,
        error: true,
        errorMessage: "Página não é relevante para o tema",
      };
    }

    // Obter dimensões da tela
    const viewport = { width: 1280, height: 720 };
    const overlap = Math.floor(viewport.height * 0.1); // 10% de sobreposição
    const scrollStep = viewport.height - overlap; // Altura do scroll com sobreposição

    // Verificar se a página contém um formulário de newsletter
    let hasForm = await agent.extract(
      "Existe um formulário de newsletter nesta página? Responda apenas com true ou false.",
      z.boolean()
    );

    // Se não encontrou o formulário, fazer scroll pela página
    let scrollPosition = 0;
    let maxScrollAttempts = 5; // Limite de tentativas de scroll
    let scrollAttempts = 0;

    while (!hasForm && scrollAttempts < maxScrollAttempts) {
      // Rolar a página
      try {
        await agent.act("Pressione Page Down para rolar a página.");
      } catch (scrollError) {
        console.log(`Falha ao rolar a página: ${scrollError.message}`);

        try {
          await agent.act("Role {scrollStep} pixels para baixo.", {
            data: { scrollStep: scrollStep },
          });
        } catch (scrollError) {
          console.log(`Falha ao rolar a página: ${scrollError.message}`);
          await agent.act("Role a página para baixo usando a barra de rolagem."); 
        }
      }

      scrollPosition += scrollStep;
      scrollAttempts++;

      // Verificar novamente se há formulário
      hasForm = await agent.extract(
        "Existe um formulário de newsletter nesta página? Responda apenas com true ou false.",
        z.boolean()
      );

      // Se chegou ao final da página e não encontrou, sair do loop
      const pageEndReached = await agent.extract(
        "Você chegou ao final da página? Responda apenas com true ou false.",
        z.boolean()
      );

      if (pageEndReached) {
        break;
      }
    }

    // Se ainda não encontrou o formulário, retornar falso
    if (!hasForm) {
      return {
        url,
        hasForm: false,
        formFound: false,
        error: true,
        errorMessage: "Formulário não encontrado após scroll",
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

    // Tentar preencher o formulário de newsletter
    try {
      await agent.act("Enter {email} in the newsletter field.", {
        data: { email: EMAIL },
      });
    } catch (actError: any) {
      // Se falhar ao preencher o formulário, tentar uma abordagem alternativa
      console.log(
        `Falha ao preencher formulário em ${url}: ${actError.message}`
      );
    }

    const result = await agent.extract(
`Analise a tela atual após tentar assinar a newsletter.

Responda EXATAMENTE neste formato JSON:
{
  "subscription_successful": true/false,
  "blocked": true/false,
  "error": true/false,
  "confirmation_message": "mensagem de confirmação ou vazio",
  "error_message": "mensagem de erro ou vazio",
  "url": "URL atual"
}

Critérios:
- "subscription_successful": true se aparecer confirmação clara (ex.: "Thanks", "You're subscribed", check verde, mensagem de sucesso)
- "blocked": true se houver bloqueio (ex.: captcha, paywall, bloqueio por região)
- "error": true se houver erro claro (ex.: "invalid email", "try again later")
- Se não houver indicação clara, defina todos como false e strings vazias`,
      SubscriptionResultSchema
    );

    return {
      ...result,
      subscription_attempted: true,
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
        error_message: formResult.errorMessage || "Formulário não encontrado",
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
        error_message: "Nenhum formulário de newsletter identificado",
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
        baseUrl: "https://999783510213.ngrok-free.app/v1", //"http://localhost:1234/v1",
        model: "ui-tars-1.5-7b-idm-full-sft",
      },
    },
    browser: {
      launchOptions: {
        args: [
          `--load-extension=${consentOMaticPath},${AdGuardPath},${busterPath}`,
          `--disable-extensions-except=${consentOMaticPath},${AdGuardPath},${busterPath}`,
          "--disable-features=Translate",
          "--block-new-web-contents",
          "--disable-popup-blocking"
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
