import fs from "node:fs";

const ENV_FILE = ".env";

if (fs.existsSync(ENV_FILE)) {
  const env = fs.readFileSync(ENV_FILE, "utf8");

  for (const line of env.split(/\r?\n/)) {
    const [key, ...values] = line.split("=");
    if (key && values.length) {
      process.env[key.trim()] = values.join("=").trim();
    }
  }
}

const TOKEN = process.env.BOT_TOKEN;
const ADMIN_IDS = (process.env.ADMIN_IDS || "")
  .split(",")
  .map(id => id.trim())
  .filter(Boolean);

if (!TOKEN || ADMIN_IDS.length !== 2) {
  throw new Error("Проверь BOT_TOKEN и ADMIN_IDS в .env");
}

const API = `https://api.telegram.org/bot${TOKEN}`;
const OFFERS_FILE = "offers.json";
const OFFERS = fs.existsSync(OFFERS_FILE)
  ? JSON.parse(fs.readFileSync(OFFERS_FILE, "utf8"))
  : {};

function saveOffers() {
  fs.writeFileSync(OFFERS_FILE, JSON.stringify(OFFERS, null, 2));
}

async function telegram(method, data = {}) {
  const response = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });

  const result = await response.json();

  if (!result.ok) {
    console.error(`Telegram API error (${method}):`, result.description);
  }

  return result;
}

function isAdmin(userId) {
  return ADMIN_IDS.includes(String(userId));
}

async function handleMessage(message) {
  if (!message?.text) return;

  const parts = message.text.trim().split(/\s+/);
  const command = parts[0].split("@")[0];

  if (command === "/start") {
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "Бот предложений NFT запущен."
    });
    return;
  }

  if (command !== "/price") return;

  if (!isAdmin(message.from.id)) {
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "У вас нет доступа."
    });
    return;
  }

  if (parts.length !== 3) {
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "Использование: /price ссылка_на_NFT количество_звёзд"
    });
    return;
  }

  const [_, nftLink, starsText] = parts;
  const stars = Number(starsText);

  if (!nftLink.startsWith("https://") || !Number.isInteger(stars) || stars <= 0) {
    await telegram("sendMessage", {
      chat_id: message.chat.id,
      text: "Укажи корректную HTTPS-ссылку и положительное число звёзд."
    });
    return;
  }

  const username = message.from.username
    ? `@${message.from.username}`
    : "Пользователь";

  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;

  const text =
    `🎁 <b>Предложение</b>\n\n` +
    `<a href="${nftLink}">Открыть подарок</a>\n\n` +
    `${username} предлагает вам <b>${stars} звёзд</b> за подарок <b>NFT</b>\n\n` +
    `Предложение действует ещё 24 ч 00 мин`;

  const sent = await telegram("sendMessage", {
    chat_id: message.chat.id,
    text,
    parse_mode: "HTML",
    reply_markup: {
      inline_keyboard: [[
        { text: "✓ Принять", callback_data: "accept" },
        { text: "✕ Отклонить", callback_data: "reject" }
      ]]
    }
  });

  if (sent.ok) {
    OFFERS[`${sent.result.chat.id}:${sent.result.message_id}`] = {
      chatId: sent.result.chat.id,
      messageId: sent.result.message_id,
      nftLink,
      stars,
      expiresAt,
      creatorId: message.from.id
    };

    saveOffers();
  }
}

async function handleCallback(callback) {
  const key = `${callback.message.chat.id}:${callback.message.message_id}`;
  const offer = OFFERS[key];

  if (!offer) {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Предложение не найдено."
    });
    return;
  }

  if (Date.now() >= offer.expiresAt) {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Срок предложения истёк."
    });
    await telegram("editMessageReplyMarkup", {
      chat_id: offer.chatId,
      message_id: offer.messageId,
      reply_markup: { inline_keyboard: [] }
    });
    delete OFFERS[key];
    saveOffers();
    return;
  }

  if (callback.data === "reject") {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Вы отклонили предложение."
    });

    await telegram("sendMessage", {
      chat_id: callback.message.chat.id,
      text: `Вы отказались от передачи подарка за ${offer.stars} звёзд.`
    });
  } else if (callback.data === "accept") {
    await telegram("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Откройте подарок по ссылке для дальнейших действий."
    });

    await telegram("sendMessage", {
      chat_id: callback.message.chat.id,
      text: "Для продолжения откройте подарок в Telegram:",
      reply_markup: {
        inline_keyboard: [[
          { text: "Открыть подарок", url: offer.nftLink }
        ]]
      }
    });
  }

  await telegram("editMessageReplyMarkup", {
    chat_id: offer.chatId,
    message_id: offer.messageId,
    reply_markup: { inline_keyboard: [] }
  });

  delete OFFERS[key];
  saveOffers();
}

async function main() {
  let offset = 0;

  console.log("Бот запущен.");

  while (true) {
    try {
      const result = await telegram("getUpdates", {
        offset,
        timeout: 30,
        allowed_updates: ["message", "callback_query"]
      });

      if (!result.ok) continue;

      for (const update of result.result) {
        offset = update.update_id + 1;

        if (update.message) await handleMessage(update.message);
        if (update.callback_query) await handleCallback(update.callback_query);
      }
    } catch (error) {
      console.error("Ошибка:", error.message);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

main();
