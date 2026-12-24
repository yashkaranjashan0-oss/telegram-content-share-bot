
const API = "https://api.telegram.org";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Telegram Content Bot is running!");
    }

    if (
      request.method !== "POST" ||
      url.pathname !== "/telegram-webhook"
    ) {
      return new Response("Not found", { status: 404 });
    }

    const secret = request.headers.get(
      "X-Telegram-Bot-Api-Secret-Token"
    );

    if (
      !env.WEBHOOK_SECRET ||
      secret !== env.WEBHOOK_SECRET
    ) {
      return new Response("Unauthorized", { status: 401 });
    }

    let update;

    try {
      update = await request.json();
    } catch {
      return new Response("Bad JSON", { status: 400 });
    }

    try {
      if (update.message) {
        await handleMessage(update.message, env);
      }
    } catch (error) {
      console.error(
        "Update failed:",
        error?.message || "Unknown error"
      );
    }

    return new Response("OK");
  },
};

async function handleMessage(message, env) {
  const chatId = message.chat?.id;
  const userId = message.from?.id;

  if (!chatId || !userId) return;

  // Admin verification
  if (String(userId) === String(env.ADMIN_ID)) {
    await handleAdminMessage(message, env);
    return;
  }

  // User sharing link handling
  if (
    message.chat.type === "private" &&
    message.text?.startsWith("/start")
  ) {
    const parts = message.text.trim().split(/\s+/);
    const code = parts[1];

    if (!code) {
      await sendMessage(
        env,
        chatId,
        "Welcome! Content receive karne ke liye sharing link open karein."
      );
      return;
    }

    if (!/^[A-Za-z0-9_-]{6,40}$/.test(code)) {
      await sendMessage(env, chatId, "Invalid sharing link.");
      return;
    }

    const item = await env.DB.prepare(
      `SELECT source_chat_id, source_message_id
       FROM contents WHERE code = ?`
    ).bind(code).first();

    if (!item) {
      await sendMessage(
        env,
        chatId,
        "Ye link invalid hai ya content delete ho chuka hai."
      );
      return;
    }

    const result = await telegram(env, "copyMessage", {
      chat_id: chatId,
      from_chat_id: item.source_chat_id,
      message_id: item.source_message_id,
    });

    if (result.ok) {
      await env.DB.prepare(
        "UPDATE contents SET views = views + 1 WHERE code = ?"
      ).bind(code).run();
    } else {
      await sendMessage(
        env,
        chatId,
        "Content deliver nahi ho paya. Admin se contact karein."
      );
    }

    return;
  }

  await sendMessage(
    env,
    chatId,
    "Content lene ke liye sharing link open karein."
  );
}

// Admin functions
async function handleAdminMessage(message, env) {
  const chatId = message.chat.id;
  const text = message.text || "";

  if (message.chat.type !== "private") {
    await sendMessage(
      env,
      chatId,
      "Bot ko private chat mein use karein."
    );
    return;
  }

  if (
    text.startsWith("/start") ||
    text.startsWith("/help")
  ) {
    await sendMessage(
      env,
      chatId,
      "🤖 Content Sharing Bot\n\n" +
      "Commands:\n" +
      "/start - Start bot\n" +
      "/help - Help\n" +
      "/stats - Bot statistics\n" +
      "/delete CODE - Delete content\n\n" +
      "Photo, video, PDF, document, audio, sticker ya text bhejein. Bot sharing link bana dega."
    );
    return;
  }

  if (text === "/stats") {
    const stats = await env.DB.prepare(
      `SELECT COUNT(*) AS total,
       COALESCE(SUM(views), 0) AS downloads
       FROM contents`
    ).first();

    await sendMessage(
      env,
      chatId,
      `📊 Bot Statistics\n\n` +
      `Total links: ${stats.total}\n` +
      `Successful deliveries: ${stats.downloads}`
    );
    return;
  }

  if (text.startsWith("/delete")) {
    const code = text.trim().split(/\s+/)[1];

    if (!code) {
      await sendMessage(
        env,
        chatId,
        "Use: /delete CONTENT_CODE"
      );
      return;
    }

    const result = await env.DB.prepare(
      "DELETE FROM contents WHERE code = ?"
    ).bind(code).run();

    await sendMessage(
      env,
      chatId,
      result.meta.changes
        ? `✅ Deleted: ${code}`
        : "Content code nahi mila."
    );

    return;
  }

  // Supported Telegram content types
  const supported =
    Boolean(message.text) ||
    Boolean(message.photo) ||
    Boolean(message.video) ||
    Boolean(message.document) ||
    Boolean(message.audio) ||
    Boolean(message.voice) ||
    Boolean(message.video_note) ||
    Boolean(message.animation) ||
    Boolean(message.sticker);

  if (!supported) {
    await sendMessage(
      env,
      chatId,
      "Unsupported content type."
    );
    return;
  }

  const code = await createContentRecord(message, env);

  const username = env.BOT_USERNAME.replace(/^@/, "");
  const shareUrl =
    `https://t.me/${username}?start=${code}`;

  await sendMessage(
    env,
    chatId,
    `✅ Your sharing link is ready!\n\n${shareUrl}\n\n` +
    `Code: ${code}\n\n` +
    `Share this link with anyone.`,
    { disable_web_page_preview: true }
  );
}

// Save content reference in D1
async function createContentRecord(message, env) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const code = randomCode();

    try {
      await env.DB.prepare(
        `INSERT INTO contents
        (code, source_chat_id, source_message_id, created_at, views)
        VALUES (?, ?, ?, ?, 0)`
      ).bind(
        code,
        message.chat.id,
        message.message_id,
        new Date().toISOString()
      ).run();

      return code;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }

  throw new Error("Unable to create content code");
}

// Generate unique random code
function randomCode() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);

  return Array.from(bytes, byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

// Send Telegram message
async function sendMessage(env, chatId, text, extra = {}) {
  return telegram(env, "sendMessage", {
    chat_id: chatId,
    text,
    ...extra,
  });
}

// Telegram API request
async function telegram(env, method, payload) {
  const response = await fetch(
    `${API}/bot${env.BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    }
  );

  const data = await response.json();

  if (!response.ok || !data.ok) {
    console.error(
      `Telegram ${method} failed:`,
      data.description || response.status
    );
  }

  return data;
}
