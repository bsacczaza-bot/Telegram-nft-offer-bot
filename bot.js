
import fs from "node:fs";

function loadEnv() {
  if (!fs.existsSync(".env")) return;

  for (const line of fs.readFileSync(".env", "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const index = trimmed.indexOf("=");
    if (index < 0) continue;

    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim();

    if (key) process.env[key] = value;
  }
}

loadEnv();

const TOKEN = process.env.BOT_TOKEN;
const ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",").map(x => x.trim()).filter(Boolean);

if (!TOKEN || ADMIN_IDS.length !== 2) {
  throw new Error("Проверь BOT_TOKEN и ADMIN_IDS в .env");
}

const API = `https://api.telegram.org/bot${TOKEN}`;
const FILE = "offers.json";

let offers = {};

if (fs.existsSync(FILE)) {
  try {
    offers = JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    offers = {};
  }
}

function save() {
  fs.writeFileSync(FILE, JSON.stringify(offers, null, 2));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function tg(method, data = {}) {
  const response = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });

  const result = await response.json();

  if (!result.ok) {
    console.error(method, result.description);
  }

  return result;
}

function isAdmin(id) {
  return ADMIN_IDS.includes(String(id));
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function remaining(expiresAt) {
  const ms = Math.max(0, expiresAt - Date.now());
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor((ms % 3600000) / 60000);

  return `${hours} ч ${String(minutes).padStart(2, "0")} мин`;
}

function offerText(offer) {
  return (
    `🎁 <b>Предложение</b>\n\n` +
    `<a href="${escapeHTML(offer.nftLink)}">Открыть подарок</a>\n\n` +
    `${escapeHTML(offer.username)} предлагает вам ` +
    `<b>${offer.stars} звёзд</b> за подарок ` +
    `<b>${escapeHTML(offer.nftName)}</b>\n\n` +
    `Предложение действует ещё ${remaining(offer.expiresAt)}`
  );
}

function offerKeyboard(key) {
  return {
    inline_keyboard: [[
      { text: "✓ Принять", callback_data: `accept:${key}` },
      { text: "✕ Отклонить", callback_data: `reject:${key}` }
    ]]
  };
}

async function sendBusiness(connectionId, chatId, text, extra = {}) {
  return tg("sendMessage", {
    business_connection_id: connectionId,
    chat_id: chatId,
    text,
    ...extra
  });
}

async function handleMessage(message) {
  if (!message?.text || !message.business_connection_id) return;
  if (message.from?.is_bot) return;

  const connectionId = message.business_connection_id;
  const chatId = message.chat.id;

  const command = message.text.trim().split(/\s+/);
  if (command[0].split("@")[0] !== "/price") return;

  if (!isAdmin(message.from.id)) {
    await sendBusiness(connectionId, chatId, "У вас нет доступа.");
    return;
  }

  if (command.length < 3) {
    await sendBusiness(
      connectionId,
      chatId,
      "Использование:\n/price ссылка_NFT количество_звёзд"
    );
    return;
  }

  const nftLink = command[1];
  const stars = Number(command[2]);
  const nftName = command.slice(3).join(" ") || "NFT";

  let parsedUrl;
  try {
    parsedUrl = new URL(nftLink);
  } catch {
    await sendBusiness(connectionId, chatId, "Некорректная ссылка.");
    return;
  }

  if (parsedUrl.protocol !== "https:" ||
      !Number.isSafeInteger(stars) || stars <= 0) {
    await sendBusiness(connectionId, chatId, "Проверь ссылку и количество звёзд.");
    return;
  }

  const username = message.from.username
    ? `@${message.from.username}`
    : message.from.first_name || "Пользователь";

  const key = `${connectionId}_${chatId}_${Date.now()}`;
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;

  const offer = {
    connectionId,
    chatId,
    stars,
    nftLink,
    nftName,
    username,
    expiresAt,
    status: "active"
  };

  const sent = await sendBusiness(
    connectionId,
    chatId,
    offerText(offer),
    {
      parse_mode: "HTML",
      reply_markup: offerKeyboard(key)
    }
  );

  if (!sent.ok) return;

  offer.messageId = sent.result.message_id;
  offers[key] = offer;
  save();

  console.log("Создано предложение:", key);
}

async function handleCallback(callback) {
  const data = callback.data || "";
  const separator = data.indexOf(":");

  if (separator < 0) return;

  const action = data.slice(0, separator);
  const key = data.slice(separator + 1);
  const offer = offers[key];

  if (!offer || offer.status !== "active") {
    await tg("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Предложение уже недоступно."
    });
    return;
  }

  if (Date.now() >= offer.expiresAt) {
    offer.status = "expired";
    save();

    await tg("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Срок предложения истёк."
    });

    await tg("editMessageReplyMarkup", {
      chat_id: offer.chatId,
      message_id: offer.messageId,
      business_connection_id: offer.connectionId,
      reply_markup: { inline_keyboard: [] }
    });

    return;
  }

  if (action !== "accept" && action !== "reject") return;

  await tg("answerCallbackQuery", {
    callback_query_id: callback.id,
    text: action === "accept" ? "Предложение принято." : "Предложение отклонено."
  });

  offer.status = action === "accept" ? "accepted" : "rejected";
  save();

  await tg("editMessageReplyMarkup", {
    chat_id: offer.chatId,
    message_id: offer.messageId,
    business_connection_id: offer.connectionId,
    reply_markup: { inline_keyboard: [] }
  });

  if (action === "reject") {
    await sendBusiness(
      offer.connectionId,
      offer.chatId,
      `Вы отказались от передачи подарка ${offer.nftName} за ${offer.stars} звёзд.`
    );
  } else {
    await sendBusiness(
      offer.connectionId,
      offer.chatId,
      "Предложение принято. Для дальнейших действий откройте подарок в Telegram:",
      {
        reply_markup: {
          inline_keyboard: [[
            { text: "Открыть подарок", url: offer.nftLink }
          ]]
        }
      }
    );
  }
}

async function handleUpdate(update) {
  if (update.business_connection) {
    const connection = update.business_connection;

    console.log(
      "Business connection:",
      connection.is_enabled ? "подключён" : "отключён",
      "can_reply:",
      connection.rights?.can_reply
    );
  }

  if (update.business_message) {
    await handleMessage(update.business_message);
  }

  if (update.callback_query) {
    await handleCallback(update.callback_query);
  }
}

async function main() {
  let offset = 0;

  console.log("Business bot запущен.");

  while (true) {
    try {
      const result = await tg("getUpdates", {
        offset,
        timeout: 30,
        allowed_updates: [
          "message",
          "business_connection",
          "business_message",
          "callback_query"
        ]
      });

      if (!result.ok) {
        await sleep(3000);
        continue;
      }

      for (const update of result.result) {
        offset = update.update_id + 1;

        try {
          await handleUpdate(update);
        } catch (error) {
          console.error("Ошибка обработки:", error);
        }
      }
    } catch (error) {
      console.error("Ошибка соединения:", error);
      await sleep(3000);
    }
  }
}

main();
