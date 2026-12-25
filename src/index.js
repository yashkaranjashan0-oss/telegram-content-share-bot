const API = "https://api.telegram.org";
const AUTO_DELETE_SECONDS = 120;

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return new Response("NUVI VAULT BOT RUNNING");
    }

    const required = [
      "BOT_TOKEN",
      "BOT_USERNAME",
      "ADMIN_ID",
      "STORAGE_CHANNEL_ID",
      "WEBHOOK_SECRET",
      "DB"
    ];

    const missing = required.filter((key) => !env[key]);

    if (missing.length) {
      console.error("Missing configuration:", missing.join(", "));
      return new Response("Missing configuration", { status: 500 });
    }

    const secret = request.headers.get(
      "X-Telegram-Bot-Api-Secret-Token"
    );

    if (secret !== env.WEBHOOK_SECRET) {
      console.error("Webhook secret verification failed");
      return new Response("Unauthorized", { status: 401 });
    }

    let update;

    try {
      update = await request.json();
    } catch (error) {
      console.error("Invalid Telegram JSON:", error);
      return new Response("Invalid JSON", { status: 400 });
    }

    if (update.message) {
      const msg = update.message;

      try {
        await handleMessage(msg, env);
      } catch (error) {
        console.error("Message processing error:", error);

        try {
          await sendMessage(
            env,
            msg.chat.id,
            "❌ Something went wrong while processing your request. Please try again or contact admin."
          );
        } catch (sendError) {
          console.error("Error notification failed:", sendError);
        }
      }
    }

    return new Response("OK");
  },

  // RUNS AUTOMATICALLY THROUGH CLOUDFLARE CRON
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(processAutoDeletes(env));
  }
};

async function handleMessage(msg, env) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = msg.text?.trim() || "";

  if (!userId) return;

  const startMatch = text.match(
    /^\/start(?:@\w+)?(?:\s+([a-zA-Z0-9_-]{1,64}))?$/
  );

  if (startMatch) {
    const code = startMatch[1];

    if (!code) {
      return sendMessage(
        env,
        chatId,
        "👋 Welcome to NUVI VAULT!\n\nSend a share link to receive its content."
      );
    }

    return deliverContent(env, chatId, code);
  }

  // ADMIN STATS
  if (/^\/stats(?:@\w+)?$/.test(text)) {
    if (!isAdmin(userId, env)) {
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

  // ADMIN DELETE
  if (/^\/delete(?:@\w+)?\s+/.test(text)) {
    if (!isAdmin(userId, env)) {
      return sendMessage(env, chatId, "⛔ Admin only.");
    }

    const code = text.split(/\s+/)[1];

    if (!code || !/^[a-zA-Z0-9_-]{1,64}$/.test(code)) {
      return sendMessage(env, chatId, "❌ Invalid share code.");
    }

    const item = await env.DB.prepare(
      `SELECT storage_chat_id, storage_message_id
       FROM shared_content
       WHERE code = ?`
    ).bind(code).first();

    if (!item) {
      return sendMessage(env, chatId, "❌ Link not found.");
    }

    const deleted = await env.DB.prepare(
      "DELETE FROM shared_content WHERE code = ?"
    ).bind(code).run();

    if (!deleted.meta?.changes) {
      return sendMessage(env, chatId, "❌ Link not found.");
    }

    try {
      await telegram(env, "deleteMessage", {
        chat_id: item.storage_chat_id,
        message_id: item.storage_message_id
      });
    } catch (error) {
      console.error("Storage cleanup failed:", error);
    }

    return sendMessage(env, chatId, "✅ Share link deleted.");
  }

  // ONLY ADMIN CAN CREATE LINKS
  if (!isAdmin(userId, env)) {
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
      "❌ Send text, photo, video, document, audio, voice, video note, sticker or animation."
    );
  }

  const code = generateCode();

  const copied = await telegram(env, "copyMessage", {
    chat_id: env.STORAGE_CHANNEL_ID,
    from_chat_id: chatId,
    message_id: msg.message_id
  });

  if (!copied.ok || !copied.result?.message_id) {
    console.error("Storage copy failed:", copied.description);

    return sendMessage(
      env,
      chatId,
      "❌ Could not save content. Check that the bot is an administrator in the storage channel."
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
    console.error("D1 insert failed:", error);

    try {
      await telegram(env, "deleteMessage", {
        chat_id: env.STORAGE_CHANNEL_ID,
        message_id: storageMessageId
      });
    } catch (cleanupError) {
      console.error("Storage cleanup failed:", cleanupError);
    }

    return sendMessage(
      env,
      chatId,
      "❌ Database error. Content was not saved."
    );
  }

  const botUsername = String(env.BOT_USERNAME).replace(/^@/, "");
  const link = `https://t.me/${botUsername}?start=${encodeURIComponent(code)}`;

  return sendMessage(
    env,
    chatId,
    `📥 <a href="${link}">Click Here to Download</a>`,
    null,
    "HTML"
  );
}

// DELIVER CONTENT + SCHEDULE AUTO DELETE
async function deliverContent(env, chatId, code) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(code)) {
    return sendMessage(env, chatId, "❌ Invalid share code.");
  }

  const item = await env.DB.prepare(
    `SELECT storage_chat_id, storage_message_id
     FROM shared_content
     WHERE code = ?`
  ).bind(code).first();

  if (!item) {
    return sendMessage(
      env,
      chatId,
      "❌ Share link not found or deleted."
    );
  }

  // CREATE AUTO DELETE QUEUE TABLE IF NEEDED
  await ensureAutoDeleteTable(env);

  const result = await telegram(env, "copyMessage", {
    chat_id: chatId,
    from_chat_id: item.storage_chat_id,
    message_id: item.storage_message_id
  });

  if (!result.ok || !result.result?.message_id) {
    console.error("Delivery failed:", result.description);

    return sendMessage(
      env,
      chatId,
      "❌ Could not deliver content. Please contact admin."
    );
  }

  const deliveredMessageId = result.result.message_id;

  // SCHEDULE DELETION AFTER 120 SECONDS
  try {
    await env.DB.prepare(
      `INSERT INTO auto_delete_queue
       (chat_id, message_id, delete_at, attempts)
       VALUES (?, ?, ?, 0)`
    ).bind(
      String(chatId),
      deliveredMessageId,
      Math.floor(Date.now() / 1000) + AUTO_DELETE_SECONDS
    ).run();

  } catch (error) {
    console.error("Auto-delete scheduling failed:", error);

    return sendMessage(
      env,
      chatId,
      "⚠️ Content delivered, but automatic deletion could not be scheduled. Please contact admin."
    );
  }

  return;
}

// CREATE AUTO DELETE TABLE
async function ensureAutoDeleteTable(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS auto_delete_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      delete_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0
    )`
  ).run();
}

// PROCESS EXPIRED MESSAGES
async function processAutoDeletes(env) {
  try {
    await ensureAutoDeleteTable(env);

    const now = Math.floor(Date.now() / 1000);

    const jobs = await env.DB.prepare(
      `SELECT id, chat_id, message_id
       FROM auto_delete_queue
       WHERE delete_at <= ?
       ORDER BY delete_at ASC
       LIMIT 100`
    ).bind(now).all();

    for (const job of jobs.results || []) {
      try {
        const result = await telegram(env, "deleteMessage", {
          chat_id: job.chat_id,
          message_id: job.message_id
        });

        if (result.ok) {
          await removeDeleteJob(env, job.id);
        } else {
          await handleDeleteFailure(env, job, result.description);
        }

      } catch (error) {
        console.error(
          "Auto-delete failed:",
          job.id,
          error
        );

        await env.DB.prepare(
          `UPDATE auto_delete_queue
           SET attempts = attempts + 1,
               delete_at = ?
           WHERE id = ?`
        ).bind(now + 60, job.id).run();
      }
    }

  } catch (error) {
    console.error("Auto-delete worker error:", error);
  }
}

async function handleDeleteFailure(env, job, description) {
  const message = String(description || "").toLowerCase();

  // MESSAGE ALREADY DELETED OR NO LONGER EXISTS
  if (
    message.includes("message to delete not found") ||
    message.includes("message can't be deleted") ||
    message.includes("message identifier is not specified")
  ) {
    return removeDeleteJob(env, job.id);
  }

  console.error("Telegram delete error:", description);

  await env.DB.prepare(
    `UPDATE auto_delete_queue
     SET attempts = attempts + 1,
         delete_at = ?
     WHERE id = ?`
  ).bind(
    Math.floor(Date.now() / 1000) + 60,
    job.id
  ).run();
}

async function removeDeleteJob(env, id) {
  await env.DB.prepare(
    "DELETE FROM auto_delete_queue WHERE id = ?"
  ).bind(id).run();
}

function isAdmin(userId, env) {
  return String(userId) === String(env.ADMIN_ID);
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
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

async function sendMessage(
  env,
  chatId,
  text,
  replyMarkup,
  parseMode
) {
  const payload = {
    chat_id: chatId,
    text
  };

  if (replyMarkup) {
    payload.reply_markup = replyMarkup;
  }

  if (parseMode) {
    payload.parse_mode = parseMode;
  }

  const result = await telegram(env, "sendMessage", payload);

  if (!result.ok) {
    throw new Error(
      `Telegram sendMessage failed: ${result.description || "Unknown error"}`
    );
  }

  return result;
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

  let result;

  try {
    result = await response.json();
  } catch {
    throw new Error(
      `Telegram API returned invalid JSON. HTTP ${response.status}`
    );
  }

  if (!response.ok) {
    throw new Error(
      `Telegram HTTP ${response.status}: ${result.description || "Request failed"}`
    );
  }

  return result;
}
