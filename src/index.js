
const TELEGRAM_API = "https://api.telegram.org";

export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return new Response("NUVI VAULT BOT is running.");
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    if (!env.BOT_TOKEN || !env.DB || !env.BOT_USERNAME) {
      return new Response("Missing environment configuration", { status: 500 });
    }

    if (env.WEBHOOK_SECRET) {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (secret !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
    }

    let update;
    try {
      update = await request.json();
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }

    if (update.message) {
      await handleMessage(update.message, env);
    }

    return new Response("OK");
  }
};

async function handleMessage(message, env) {
  const chatId = message.chat.id;
  const userId = message.from?.id;
  const text = message.text?.trim() || "";

  if (text.startsWith("/start")) {
    const code = text.split(/\s+/)[1];

    if (!code) {
      return sendMessage(env, chatId,
        "👋 Welcome to NUVI VAULT!\n\nSend me text, links, photos, videos or files to create a share link."
      );
    }

    return deliverContent(env, chatId, code);
  }

  if (text === "/stats") {
    const result = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM shared_content"
    ).first();

    return sendMessage(env, chatId,
      `📊 Total shared links: ${result?.total || 0}`
    );
  }

  if (!env.ADMIN_ID || String(userId) !== String(env.ADMIN_ID)) {
    return sendMessage(env, chatId, "⛔ Only the bot admin can create share links.");
  }

  if (text.startsWith("/delete ")) {
    const code = text.split(/\s+/)[1];

    if (!code) {
      return sendMessage(env, chatId, "Usage: /delete CODE");
    }

    const result = await env.DB.prepare(
      "DELETE FROM shared_content WHERE code = ?"
    ).bind(code).run();

    return sendMessage(env, chatId,
      result.meta.changes
        ? "✅ Share link deleted."
        : "❌ Link not found."
    );
  }

  const code = generateCode();
  let contentType;
  let content = null;
  let fileId = null;
  let caption = message.caption || null;

  if (message.photo) {
    contentType = "photo";
    fileId = message.photo[message.photo.length - 1].file_id;
  } else if (message.video) {
    contentType = "video";
    fileId = message.video.file_id;
  } else if (message.document) {
    contentType = "document";
    fileId = message.document.file_id;
  } else if (message.audio) {
    contentType = "audio";
    fileId = message.audio.file_id;
  } else if (message.voice) {
    contentType = "voice";
    fileId = message.voice.file_id;
  } else if (message.video_note) {
    contentType = "video_note";
    fileId = message.video_note.file_id;
  } else if (message.animation) {
    contentType = "animation";
    fileId = message.animation.file_id;
  } else if (message.sticker) {
    contentType = "sticker";
    fileId = message.sticker.file_id;
  } else if (message.text && !text.startsWith("/")) {
    contentType = "text";
    content = text;
  } else {
    return sendMessage(env, chatId,
      "❌ Unsupported message. Send text, link, photo, video or file."
    );
  }

  try {
    await env.DB.prepare(
      `INSERT INTO shared_content
       (code, content_type, content, file_id, caption, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(
      code,
      contentType,
      content,
      fileId,
      caption,
      String(userId)
    ).run();

    const link = `https://t.me/${env.BOT_USERNAME}?start=${code}`;

    return sendMessage(env, chatId,
      `✅ Your share link is ready!\n\n${link}`,
      {
        inline_keyboard: [[
          { text: "🔗 Open Share Link", url: link }
        ]]
      }
    );
  } catch (error) {
    console.error("Save error:", error);
    return sendMessage(env, chatId, "❌ Could not save content. Please try again.");
  }
}

async function deliverContent(env, chatId, code) {
  const item = await env.DB.prepare(
    "SELECT * FROM shared_content WHERE code = ?"
  ).bind(code).first();

  if (!item) {
    return sendMessage(env, chatId, "❌ This share link is invalid or deleted.");
  }

  if (item.content_type === "text") {
    return sendMessage(env, chatId, item.content || "");
  }

  const methods = {
    photo: "sendPhoto",
    video: "sendVideo",
    document: "sendDocument",
    audio: "sendAudio",
    voice: "sendVoice",
    video_note: "sendVideoNote",
    animation: "sendAnimation",
    sticker: "sendSticker"
  };

  const method = methods[item.content_type];
  if (!method || !item.file_id) {
    return sendMessage(env, chatId, "❌ This content cannot be delivered.");
  }

  const payload = {
    chat_id: chatId,
    [item.content_type === "photo" ? "photo" : item.content_type]: item.file_id
  };

  if (item.caption && !["sticker", "video_note"].includes(item.content_type)) {
    payload.caption = item.caption;
  }

  const response = await telegram(env, method, payload);

  if (!response.ok) {
    console.error("Telegram delivery error:", response.description);
    return sendMessage(env, chatId, "❌ Could not send this content.");
  }
}

function generateCode() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

async function sendMessage(env, chatId, text, replyMarkup) {
  const payload = { chat_id: chatId, text };

  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }

  return telegram(env, "sendMessage", payload);
}

async function telegram(env, method, payload) {
  const response = await fetch(
    `${TELEGRAM_API}/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }
  );

  return response.json();
}
