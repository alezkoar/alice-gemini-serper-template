
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { rootCertificates } from "node:tls";

const GIGACHAT_CA = [
  readFileSync(new URL("../certs/russian_trusted_root_ca_pem.crt", import.meta.url)),
  readFileSync(new URL("../certs/russian_trusted_sub_ca_pem.crt", import.meta.url))
];

const DEFAULT_MODEL = "GigaChat-3-Ultra";

const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;

const TOTAL_RESPONSE_BUDGET_MS = 3600;
const SERPER_TIMEOUT_MS = 600;
const GIGACHAT_AUTH_TIMEOUT_MS = 1500;

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами или длинные вступления.",
  "Если вопрос требует актуальных данных и переданы результаты поиска, опирайся на них; не выдумывай отсутствующие факты.",
  "Учитывай историю диалога. Если пользователь задаёт короткий уточняющий вопрос или просит выполнить действие с предыдущим результатом, используй контекст предыдущих сообщений. Не переспрашивай то, что уже известно из истории.",
  "Если не знаешь ответа, честно скажи об этом."
].join(" ");

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: { history }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить .";

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );

  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();

  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|найди|поищи|актуальн|сколько стоит|свежие данные/i.test(text);
}

function safeHistory(history) {
  if (!Array.isArray(history)) return [];

  return history
    .filter(item =>
      item &&
      (item.role === "user" || item.role === "model") &&
      typeof item.text === "string"
    )
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({
      role: item.role,
      text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS)
    }));
}

async function fetchJson(url, options = {}, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const isGigaChat =
      url.includes("ngw.devices.sberbank.ru") ||
      url.includes("api.giga.chat");

    const timer = setTimeout(() => {
      req.destroy(new Error("REQUEST_TIMEOUT"));
    }, Math.max(100, timeoutMs));

    const requestOptions = {
      method: options.method || "GET",
      headers: options.headers || {},
      ...(isGigaChat
        ? { ca: [...rootCertificates, ...GIGACHAT_CA] }
        : {})
    };

    const req = httpsRequest(url, requestOptions, response => {
      let rawData = "";

      response.setEncoding("utf8");

      response.on("data", chunk => {
        rawData += chunk;
      });

      response.on("end", () => {
        clearTimeout(timer);

        let data = {};

        try {
          data = JSON.parse(rawData);
        } catch {
          data = {};
        }

        resolve({
          response: {
            ok: response.statusCode >= 200 && response.statusCode < 300,
            status: response.statusCode
          },
          data
        });
      });
    });

    req.on("error", error => {
      clearTimeout(timer);
      reject(error);
    });

    if (options.body) {
      req.write(options.body);
    }

    req.end();
  });
}

async function searchWeb(query, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 150) return "";

  try {
    const { response, data } = await fetchJson(
      "https://google.serper.dev/search",
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          q: query,
          gl: "ru",
          hl: "ru",
          num: 3
        })
      },
      Math.min(SERPER_TIMEOUT_MS, timeoutMs)
    );

    if (!response.ok) {
      console.warn("Serper request failed with HTTP", response.status);
      return "";
    }

    const items = (Array.isArray(data.organic) ? data.organic : [])
      .slice(0, 3)
      .map((item, i) => {
        const title = String(item.title || "").slice(0, 180);
        const snippet = String(item.snippet || "").slice(0, 350);
        const link = String(item.link || "").slice(0, 240);
        return `${i + 1}. ${title}: ${snippet} ${link}`.trim();
      });

    const answerBox = data.answerBox?.answer || data.answerBox?.snippet;

    if (answerBox) {
      items.unshift(
        `Краткий  поисковика: ${String(answerBox).slice(0, 350)}`
      );
    }

    return items.length ? items.join("\n") : "";
  } catch (error) {
    console.warn("Serper request did not finish in time; continuing without search.");
    return "";
  }
}

// Получаем и сохраняем Access token.
// Повторно запрашиваем его только после истечения срока действия.
async function getGigaChatAccessToken(timeoutMs) {
  const authKey = process.env.GIGACHAT_AUTH_KEY;
  const scope = process.env.GIGACHAT_SCOPE || "GIGACHAT_API_PERS";

  if (!authKey) throw new Error("MISSING_GIGACHAT_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const cached = globalThis.__gigachatTokenCache;

  if (cached && cached.expiresAt > Date.now() + 60000) {
    return cached.accessToken;
  }

  const form = new URLSearchParams();
  form.set("scope", scope);

  const { response, data } = await fetchJson(
    "https://ngw.devices.sberbank.ru:9443/api/v2/oauth",
    {
      method: "POST",
      headers: {
        "Authorization": `Basic ${authKey}`,
        "RqUID": randomUUID(),
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json"
      },
      body: form.toString()
    },
    timeoutMs
  );

  if (!response.ok) {
    console.error("GigaChat OAuth failed with HTTP", response.status);

    if (response.status === 401 || response.status === 403) {
      throw new Error("GIGACHAT_AUTH_REJECTED");
    }

    if (response.status === 429) {
      throw new Error("GIGACHAT_QUOTA");
    }

    throw new Error("GIGACHAT_AUTH_FAILED");
  }

  if (!data.access_token) {
    throw new Error("GIGACHAT_EMPTY_TOKEN");
  }

  const expiresAt = data.expires_at
    ? Number(data.expires_at) * 1000
    : Date.now() + 29 * 60 * 1000;

  globalThis.__gigachatTokenCache = {
    accessToken: data.access_token,
    expiresAt
  };

  return data.access_token;
}

async function askGigaChat(text, history, searchContext, timeoutMs) {
  const authStartedAt = Date.now();

  if (timeoutMs < 500) {
    throw new Error("TIME_BUDGET_EXHAUSTED");
  }

  const authTimeout = Math.min(
    GIGACHAT_AUTH_TIMEOUT_MS,
    timeoutMs - 300
  );

  const accessToken = await getGigaChatAccessToken(authTimeout);

  const remainingAfterAuth = timeoutMs - (Date.now() - authStartedAt);

  if (remainingAfterAuth < 250) {
    throw new Error("TIME_BUDGET_EXHAUSTED");
  }

  const model = String(
    process.env.GIGACHAT_MODEL || DEFAULT_MODEL
  ).trim();

  const messages = [
    {
      role: "system",
      content: SYSTEM_PROMPT
    },

    ...safeHistory(history).map(item => ({
      role: item.role === "model" ? "assistant" : "user",
      content: item.text
    }))
  ];

  const prompt = searchContext
    ? `${text}\n\nРезультаты поиска в интернете:\n${searchContext}\nИспользуй их только там, где они относятся к вопросу.`
    : text;

  messages.push({
    role: "user",
    content: prompt
  });

  const { response, data } = await fetchJson(
    "https://api.giga.chat/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json"
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.5,
        max_tokens: 240
      })
    },
    remainingAfterAuth
  );

  if (!response.ok) {
    console.error("GigaChat request failed with HTTP", response.status);

    if (response.status === 401 || response.status === 403) {
      globalThis.__gigachatTokenCache = null;
      throw new Error("GIGACHAT_AUTH_REJECTED");
    }

    if (response.status === 429) {
      throw new Error("GIGACHAT_QUOTA");
    }

    if (response.status === 404) {
      throw new Error("GIGACHAT_MODEL_NOT_FOUND");
    }

    throw new Error("GIGACHAT_REQUEST_FAILED");
  }

  const answer = data?.choices?.[0]?.message?.content;

  if (typeof answer !== "string" || !answer.trim()) {
    throw new Error("GIGACHAT_EMPTY_RESPONSE");
  }

  return answer.trim();
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GIGACHAT_KEY":
      return "Сервер пока не настроен. Проверьте GIGACHAT_AUTH_KEY в Vercel.";
    case "REQUEST_TIMEOUT":
    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Не успела подготовить . Попробуйте задать вопрос ещё раз.";
      
    case "GIGACHAT_AUTH_REJECTED":
      return "Не удалось авторизоваться в GigaChat. Проверьте ключ авторизации и настройки доступа.";

    case "GIGACHAT_AUTH_FAILED":
    case "GIGACHAT_EMPTY_TOKEN":
      return "Не удалось получить токен GigaChat. Попробуйте позже.";

    case "GIGACHAT_QUOTA":
      return "Сейчас превышен лимит запросов GigaChat. Попробуйте позже.";

    case "GIGACHAT_MODEL_NOT_FOUND":
      return "Выбранная модель GigaChat недоступна. Проверьте настройки модели.";

    case "TIME_BUDGET_EXHAUSTED":
    case "AbortError":
      return "Не успела подготовить . Попробуйте задать вопрос ещё раз.";

    default:
      return "Не получилось получить  от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gigachat-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  const startedAt = Date.now();
  const remainingMs = () =>
    TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);

  const body = req.body && typeof req.body === "object"
    ? req.body
    : {};

  const text = String(
    body?.request?.command ||
    body?.request?.original_utterance ||
    ""
  ).trim();

  const oldHistory = safeHistory(body?.state?.session?.history);

  if (!text) {
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ить на вопрос или найти актуальную информацию. Что хочешь узнать?",
      false,
      oldHistory
    ));
  }

  try {
    let searchContext = "";

    if (isSearchIntent(text) && process.env.SERPER_API_KEY) {
      searchContext = await searchWeb(
        text,
        Math.min(
          SERPER_TIMEOUT_MS,
          Math.max(0, remainingMs() - 2600)
        )
      );
    }

    const answer = await askGigaChat(
      text,
      oldHistory,
      searchContext,
      Math.max(0, remainingMs() - 200)
    );

    const history = [
      ...oldHistory,
      {
        role: "user",
        text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS)
      },
      {
        role: "model",
        text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS)
      }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(
      aliceResponse(answer, false, history)
    );
  } catch (error) {
    const safeError = error?.message === "AbortError"
      ? "TIME_BUDGET_EXHAUSTED"
      : error;

    console.warn("Alice webhook error:", {
  message: safeError?.message,
  cause: safeError?.cause?.message,
  code: safeError?.cause?.code
});

    return res.status(200).json(
      aliceResponse(errorForUser(safeError), false, oldHistory)
    );
  }
}

export {
  aliceResponse,
  fitAliceText,
  isSearchIntent,
  safeHistory
};
