const API = "https://api.telegram.org";

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("NUVI VAULT BOT RUNNING");
    }

    if (
      !env.BOT_TOKEN ||
      !env.BOT_USERNAME ||
      !env.ADMIN_ID ||
      !env.STORAGE_CHANNEL_ID ||
      !env.DB ||
      !env.WEBHOOK_SECRET
    ) {
      return new Response("Missing configuration", { status: 500 });
    }

    const secret = request.headers.get(
      "X-Telegram-Bot-Api-Secret-Token"
    );

    if (secret !== env.WEBHOOK_SECRET) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update;

    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    if (update.message) {
      try {
        await handleMessage(update.message, env);
      } catch (error) {
        console.error("Bot error:", error);
      }
    }

    return new Response("OK");
  }
};

async function handleMessage(msg, env) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = msg.text?.trim() || "";

  if (text.startsWith("/start")) {
    const code = text.split(/\s+/)[1];

    if (!code) {
      return sendMessage(
        env,
        chatId,
        "👋 Welcome to NUVI VAULT!\n\nSend a share link to receive its content."
      );
    }

    return deliverContent(env, chatId, code);
  }

  if (text === "/stats") {
    if (String(userId) !== String(env.ADMIN_ID)) {
      return sendMessage(env, chatId, "⛔ Admin only.");
    }

    const result = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM shared_content"
    ).first();

    return sendMessage(
      env,
      chatId,
      `📊 Total Share Links: ${result?.total || 0}`
    );
  }

  if (text.startsWith("/delete ")) {
    if (String(userId) !== String(env.ADMIN_ID)) {
      return sendMessage(env, chatId, "⛔ Admin only.");
    }

    const code = text.split(/\s+/)[1];

    const result = await env.DB.prepare(
      "DELETE FROM shared_content WHERE code = ?"
    ).bind(code).run();

    return sendMessage(
      env,
      chatId,
      result.meta.changes
        ? "✅ Share link deleted."
        : "❌ Link not found."
    );
  }

  if (String(userId) !== String(env.ADMIN_ID)) {
    return sendMessage(
      env,
      chatId,
      "⛔ Only the admin can create share links."
    );
  }

  if (!isSupportedMessage(msg)) {
    return sendMessage(
      env,
      chatId,
      "❌ Send text, photo, video, document, audio, voice, sticker or animation."
    );
  }

  const code = generateCode();

  // Copy the original message into the private storage channel.
  const copied = await telegram(env, "copyMessage", {
    chat_id: env.STORAGE_CHANNEL_ID,
    from_chat_id: chatId,
    message_id: msg.message_id
  });

  if (!copied.ok) {
    console.error("Storage copy failed:", copied.description);

    return sendMessage(
      env,
      chatId,
      "❌ Could not save to storage channel. Check bot admin permissions."
    );
  }

  const storageMessageId = copied.result.message_id;

  try {
    await env.DB.prepare(
      `INSERT INTO shared_content
       (code, content_type, content, file_id, caption,
        created_by, storage_chat_id, storage_message_id)
       VALUES (?, ?, NULL, NULL, ?, ?, ?, ?)`
    ).bind(
      code,
      getContentType(msg),
      msg.caption || null,
      String(userId),
      String(env.STORAGE_CHANNEL_ID),
      storageMessageId
    ).run();
  } catch (error) {
    console.error("Database save failed:", error);

    // Remove the copied message if database insertion fails.
    await telegram(env, "deleteMessage", {
      chat_id: env.STORAGE_CHANNEL_ID,
      message_id: storageMessageId
    });

    return sendMessage(
      env,
      chatId,
      "❌ Database error. Content was not saved."
    );
  }

  const link = `https://t.me/${env.BOT_USERNAME}?start=${code}`;

  return sendMessage(
    env,
    chatId,
    `✅ Content saved successfully!\n\n🔗 Share Link:\n${link}`,
    {
      inline_keyboard: [[
        { text: "🔗 Open Share Link", url: link }
      ]]
    }
  );
}

async function deliverContent(env, chatId, code) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(code)) {
    return sendMessage(env, chatId, "❌ Invalid share code.");
  }

  const item = await env.DB.prepare(
    `SELECT storage_chat_id, storage_message_id
     FROM shared_content WHERE code = ?`
  ).bind(code).first();

  if (!item) {
    return sendMessage(
      env,
      chatId,
      "❌ Share link not found or deleted."
    );
  }

  const result = await telegram(env, "copyMessage", {
    chat_id: chatId,
    from_chat_id: item.storage_chat_id,
    message_id: item.storage_message_id
  });

  if (!result.ok) {
    console.error("Delivery failed:", result.description);

    return sendMessage(
      env,
      chatId,
      "❌ Could not deliver content. Please contact admin."
    );
  }
}

function isSupportedMessage(msg) {
  return Boolean(
    msg.text ||
    msg.photo ||
    msg.video ||
    msg.document ||
    msg.audio ||
    msg.voice ||
    msg.video_note ||
    msg.animation ||
    msg.sticker
  );
}

function getContentType(msg) {
  if (msg.photo) return "photo";
  if (msg.video) return "video";
  if (msg.document) return "document";
  if (msg.audio) return "audio";
  if (msg.voice) return "voice";
  if (msg.video_note) return "video_note";
  if (msg.animation) return "animation";
  if (msg.sticker) return "sticker";
  return "text";
}

function generateCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(9));

  return Array.from(bytes)
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sendMessage(env, chatId, text, replyMarkup) {
  const payload = {
    chat_id: chatId,
    text
  };

  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }

  return telegram(env, "sendMessage", payload);
}

async function telegram(env, method, payload) {
  const response = await fetch(
    `${API}/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    }
  );

  return response.json();
}
