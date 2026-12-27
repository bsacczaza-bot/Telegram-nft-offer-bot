
import fs from "node:fs";

function loadEnv() {
  if (!fs.existsSync(".env")) return;

  for (const line of fs.readFileSync(".env", "utf8").split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const i = s.indexOf("=");
    if (i > 0) process.env[s.slice(0, i).trim()] = s.slice(i + 1).trim();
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
const OFFERS_FILE = "offers.json";
const BUSINESS_FILE = "business.json";

function readJSON(file) {
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, "{}");
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

let offers = readJSON(OFFERS_FILE);
let connections = readJSON(BUSINESS_FILE);

function saveOffers() {
  fs.writeFileSync(OFFERS_FILE, JSON.stringify(offers, null, 2));
}

function saveConnections() {
  fs.writeFileSync(BUSINESS_FILE, JSON.stringify(connections, null, 2));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const isAdmin = id => ADMIN_IDS.includes(String(id));

async function tg(method, data = {}) {
  const response = await fetch(`${API}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data)
  });

  const result = await response.json();

  if (!result.ok) {
    console.error(`Telegram ${method}: ${result.description}`);
  }

  return result;
}

function normalize(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseGiftLink(link) {
  const url = new URL(link);

  if (url.protocol !== "https:" || url.hostname !== "t.me") {
    throw new Error("Нужна ссылка Telegram вида https://t.me/nft/Название-номер");
  }

  const slug = url.pathname.split("/").filter(Boolean).pop() || "";
  const match = slug.match(/^(.+)-(\d+)$/);

  if (!match) {
    throw new Error("Не удалось определить название и номер NFT из ссылки.");
  }

  return {
    slug: match[1],
    number: Number(match[2])
  };
}

function remaining(expiresAt) {
  const ms = Math.max(0, expiresAt - Date.now());
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return `${h} ч ${String(m).padStart(2, "0")} мин`;
}

function offerText(offer) {
  let status = "";

  if (offer.status === "accepted") {
    status = "\n\nВы приняли предложение. Отправьте указанный подарок в этот Business-чат.";
  } else if (offer.status === "completed") {
    status = "\n\nПодарок получен. Сделка подтверждена.";
  } else if (offer.status === "expired") {
    status = "\n\nСрок предложения истёк.";
  } else if (offer.status === "rejected") {
    status = "\n\nПредложение отклонено.";
  }

  return (
    `🎁 <b>Предложение</b>\n\n` +
    `<a href="${offer.link}">Открыть NFT</a>\n\n` +
    `Предлагаемая сумма: <b>${offer.stars} звёзд</b>\n` +
    `Подарок: <b>${offer.slug} #${offer.number}</b>\n\n` +
    (offer.status === "pending"
      ? `Предложение действует ещё ${remaining(offer.expiresAt)}`
      : "") +
    status
  );
}

function keyboard(key) {
  return {
    inline_keyboard: [[
      { text: "✓ Принять", callback_data: `accept:${key}` },
      { text: "✕ Отклонить", callback_data: `reject:${key}` }
    ]]
  };
}

async function businessSend(offer, text, extra = {}) {
  return tg("sendMessage", {
    business_connection_id: offer.connectionId,
    chat_id: offer.chatId,
    text,
    ...extra
  });
}

async function editOffer(offer) {
  return tg("editMessageText", {
    business_connection_id: offer.connectionId,
    chat_id: offer.chatId,
    message_id: offer.messageId,
    text: offerText(offer),
    parse_mode: "HTML",
    reply_markup: offer.status === "pending" ? keyboard(offer.key) : {
      inline_keyboard: []
    }
  });
}

// Команда отправляется администратором в личный чат с ботом:
// /price CHAT_ID STARS https://t.me/nft/Name-123
async function handleAdminMessage(message) {
  if (!message.text || !isAdmin(message.from.id)) return;

  const parts = message.text.trim().split(/\s+/);
  const command = parts[0].split("@")[0];

  if (command === "/start") {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text:
        "Панель администратора.\n\n" +
        "Команда:\n/price CHAT_ID STARS NFT_LINK\n\n" +
        "Пример:\n/price 123456789 888 https://t.me/nft/MoonPendant-71175"
    });
    return;
  }

  if (command !== "/price") return;

  if (parts.length !== 4) {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: "Формат: /price CHAT_ID STARS NFT_LINK"
    });
    return;
  }

  const chatId = parts[1];
  const stars = Number(parts[2]);
  const link = parts[3];

  if (!/^-?\d+$/.test(chatId) || !Number.isSafeInteger(stars) || stars <= 0) {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: "Проверь CHAT_ID и количество звёзд."
    });
    return;
  }

  let gift;
  try {
    gift = parseGiftLink(link);
  } catch (error) {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: error.message
    });
    return;
  }

  const connection = Object.values(connections)
    .find(c => c.is_enabled && c.rights?.can_reply && c.rights?.can_view_gifts_and_stars);

  if (!connection) {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text:
        "Нет активного Business-подключения с правами can_reply " +
        "и can_view_gifts_and_stars. Переподключи бота и выдай эти права."
    });
    return;
  }

  const key = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const offer = {
    key,
    connectionId: connection.id,
    chatId: Number(chatId),
    stars,
    link,
    slug: gift.slug,
    number: gift.number,
    status: "pending",
    expiresAt: Date.now() + 24 * 60 * 60 * 1000
  };

  const sent = await businessSend(
    offer,
    offerText(offer),
    {
      parse_mode: "HTML",
      reply_markup: keyboard(key)
    }
  );

  if (!sent.ok) {
    await tg("sendMessage", {
      chat_id: message.chat.id,
      text: "Не удалось отправить предложение. Проверь Business-права и CHAT_ID."
    });
    return;
  }

  offer.messageId = sent.result.message_id;
  offers[key] = offer;
  saveOffers();

  await tg("sendMessage", {
    chat_id: message.chat.id,
    text: `Предложение отправлено в чат ${chatId}.`
  });
}

async function handleBusinessMessage(message) {
  const connectionId = message.business_connection_id;
  if (!connectionId) return;

  console.log("Business chat ID:", message.chat.id);

  // Telegram присылает сервисное сообщение о полученном подарке.
  const giftInfo = message.gift || message.unique_gift;
  if (!giftInfo) return;

  const ownedGiftId = giftInfo.owned_gift_id;
  const gift = giftInfo.gift || {};
  const giftName = gift.name || gift.base_name || "";
  const giftNumber = Number(gift.number || 0);

  if (!ownedGiftId) {
    console.log("В сообщении о подарке нет owned_gift_id.");
    return;
  }

  // Проверяем, что подарок действительно появился среди подарков Business-аккаунта.
  const result = await tg("getBusinessAccountGifts", {
    business_connection_id: connectionId,
    limit: 100
  });

  if (!result.ok) return;

  const received = result.result.gifts || [];
  const owned = received.find(item => item.owned_gift_id === ownedGiftId);

  if (!owned) {
    console.log("Подарок пока не найден в списке Business-подарков.");
    return;
  }

  const ownedData = owned.gift || {};
  const receivedName = ownedData.name || ownedData.base_name || giftName;
  const receivedNumber = Number(ownedData.number || giftNumber);

  const matchingOffer = Object.values(offers).find(offer =>
    offer.status === "accepted" &&
    offer.connectionId === connectionId &&
    Number(offer.chatId) === Number(message.chat.id) &&
    normalize(offer.slug) === normalize(receivedName) &&
    offer.number === receivedNumber
  );

  if (!matchingOffer) {
    console.log("Подарок получен, но подходящее принятое предложение не найдено.");
    return;
  }

  matchingOffer.status = "completed";
  matchingOffer.ownedGiftId = ownedGiftId;
  matchingOffer.receivedAt = Date.now();
  saveOffers();

  await editOffer(matchingOffer);

  await businessSend(
    matchingOffer,
    `Подарок ${receivedName} #${receivedNumber} получен. Сделка отмечена как выполненная.\n\n` +
    `Предложенная сумма: ${matchingOffer.stars} звёзд. Автоматическая выплата не производилась.`
  );

  for (const adminId of ADMIN_IDS) {
    await tg("sendMessage", {
      chat_id: adminId,
      text:
        `Получен NFT: ${receivedName} #${receivedNumber}\n` +
        `От пользователя: ${message.chat.id}\n` +
        `Предложение: ${matchingOffer.stars} звёзд.\n` +
        `Выплата автоматически не производилась.`
    });
  }
}

async function handleCallback(callback) {
  const [action, key] = (callback.data || "").split(":");
  const offer = offers[key];

  if (!offer || offer.status !== "pending") {
    await tg("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Предложение уже недоступно."
    });
    return;
  }

  if (Date.now() >= offer.expiresAt) {
    offer.status = "expired";
    saveOffers();
    await editOffer(offer);

    await tg("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Срок предложения истёк."
    });
    return;
  }

  if (action === "accept") {
    offer.status = "accepted";
    offer.acceptedAt = Date.now();
    saveOffers();
    await editOffer(offer);

    await businessSend(
      offer,
      `Вы приняли предложение.\n\n` +
      `Отправьте подарок <b>${offer.slug} #${offer.number}</b> ` +
      `в этот Business-чат.\n\n` +
      `После поступления подарка бот проверит его автоматически.\n` +
      `Предложение: ${offer.stars} звёзд. Выплата автоматически не производится.`,
      { parse_mode: "HTML" }
    );

    await tg("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Ожидаем поступления NFT."
    });
    return;
  }

  if (action === "reject") {
    offer.status = "rejected";
    saveOffers();
    await editOffer(offer);

    await businessSend(
      offer,
      `Вы отказались от предложения за ${offer.stars} звёзд.`
    );

    await tg("answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "Предложение отклонено."
    });
  }
}

async function handleUpdate(update) {
  if (update.business_connection) {
    const connection = update.business_connection;
    connections[connection.id] = connection;
    saveConnections();

    console.log(
      "Business connection:",
      connection.is_enabled ? "подключён" : "отключён",
      connection.rights
    );
  }

  if (update.message) {
    await handleAdminMessage(update.message);
  }

  if (update.business_message) {
    await handleBusinessMessage(update.business_message);
  }

  if (update.callback_query) {
    await handleCallback(update.callback_query);
  }
}

// Обновление таймера и автоматическое истечение предложений.
async function updateTimers() {
  for (const offer of Object.values(offers)) {
    if (offer.status !== "pending") continue;

    if (Date.now() >= offer.expiresAt) {
      offer.status = "expired";
      saveOffers();
      await editOffer(offer);
    } else {
      await editOffer(offer);
    }
  }
}

setInterval(() => {
  updateTimers().catch(error => console.error("Ошибка таймера:", error));
}, 60_000);

async function main() {
  let offset = 0;

  console.log("Business NFT bot запущен.");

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
          console.error("Ошибка обновления:", error);
        }
      }
    } catch (error) {
      console.error("Ошибка соединения:", error);
      await sleep(3000);
    }
  }
}

main();
