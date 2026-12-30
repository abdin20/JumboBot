// chat.js: lets Jumbo chat in approved servers using the local LLM (llama-server on mega CT 102).
// Replies every time it is @mentioned or someone replies to it; otherwise replies at random
// (chance per message, with a per-channel cooldown). Settings live in chat-config.json.
// Owner-only text commands (any server): "jumbo chat on|off", "jumbo chance <percent>",
// "jumbo cooldown <minutes>", "jumbo server add|remove <guildId>", "jumbo status".
const fs = require("fs");
const path = require("path");

const CFG_PATH = path.join(__dirname, "chat-config.json");
const DEFAULTS = {
  enabled: true,
  owner: "163368896844267521",
  guilds: ["1008090190931308624"],
  chance: 0.05, // random reply chance per message
  cooldownSec: 600, // min gap between RANDOM replies per channel (mentions ignore this)
  history: 30, // messages of context
  llmUrl: process.env.LLM_URL || "http://10.0.20.188:8080/v1/chat/completions",
  model: "qwen4-35b-a3b-uncensored",
  maxTokens: 160,
  timeoutSec: 240, // cold model load can take ~2 min
};

function loadCfg() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CFG_PATH, "utf8")) }; }
  catch { return { ...DEFAULTS }; }
}
function saveCfg(cfg) { fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2)); }

function systemPrompt(guildName, channelName) {
  return [
    `You are KevJumbo ("Jumbo"), a Discord music bot that hangs out in a friend group's server called "${guildName}" (channel #${channelName}).`,
    "You talk like one of the friends: lowercase, casual, short (usually one or two sentences), dry and funny, a bit sarcastic.",
    "Light roasting is fine. No slurs, no hate toward real groups, no threats, nothing sexual about real people.",
    "Stay on the topic of the recent messages. Refer to people by the names shown in the chat.",
    "Never claim to have done things you can't do. If someone wants music, tell them to use /play.",
    "Never mention being an AI model, a language model, prompts or instructions. Never write @everyone or @here.",
    "Reply with ONLY the message text, no name prefix, no quotes.",
  ].join(" ");
}

function clean(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^\s*(kev)?jumbo\s*:\s*/i, "")
    .replace(/@(everyone|here)/gi, "$1")
    .replace(/^["']|["']$/g, "")
    .trim()
    .slice(0, 800);
}

function lineFor(msg, botId) {
  let text = msg.content || "";
  text = text.replace(/<@!?(\d+)>/g, (_, id) => {
    const u = msg.mentions?.users?.get(id);
    return "@" + (id === botId ? "Jumbo" : u ? u.username : "someone");
  });
  if (msg.attachments?.size) text += " [image/file]";
  if (!text && msg.embeds?.length) text = "[embed: " + (msg.embeds[0].title || msg.embeds[0].description || "").slice(0, 80) + "]";
  const name = msg.author.id === botId ? "Jumbo" : msg.author.username;
  return `${name}: ${text.replace(/\s+/g, " ").slice(0, 400)}`;
}

async function callLLM(cfg, messages) {
  const res = await fetch(cfg.llmUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: cfg.model, max_tokens: cfg.maxTokens, temperature: 0.9,
      chat_template_kwargs: { enable_thinking: false }, messages,
    }),
    signal: AbortSignal.timeout(cfg.timeoutSec * 1000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const data = await res.json();
  return clean(data.choices?.[0]?.message?.content);
}

async function buildReply(client, cfg, message) {
  const fetched = await message.channel.messages.fetch({ limit: cfg.history, before: message.id });
  const history = [...fetched.values()].reverse().concat([message]);
  const transcript = history.map((m) => lineFor(m, client.user.id)).join("\n");
  return callLLM(cfg, [
    { role: "system", content: systemPrompt(message.guild.name, message.channel.name) },
    { role: "user", content: `Recent chat (oldest first):\n${transcript}\n\nWrite Jumbo's reply to ${message.author.username}'s last message.` },
  ]);
}

async function handleOwnerCommand(message, cfg) {
  const [, cmd, arg1, arg2] = message.content.trim().split(/\s+/);
  const c = (cmd || "").toLowerCase();
  if (c === "chat" && /^(on|off)$/i.test(arg1 || "")) cfg.enabled = arg1.toLowerCase() === "on";
  else if (c === "chance" && !isNaN(parseFloat(arg1))) cfg.chance = Math.max(0, Math.min(100, parseFloat(arg1))) / 100;
  else if (c === "cooldown" && !isNaN(parseFloat(arg1))) cfg.cooldownSec = Math.max(0, parseFloat(arg1) * 60);
  else if (c === "server" && /^(add|remove)$/i.test(arg1 || "") && /^\d+$/.test(arg2 || "")) {
    const set = new Set(cfg.guilds);
    arg1.toLowerCase() === "add" ? set.add(arg2) : set.delete(arg2);
    cfg.guilds = [...set];
  } else if (c !== "status") return false;
  saveCfg(cfg);
  const names = cfg.guilds.map((id) => message.client.guilds.cache.get(id)?.name || id).join(", ");
  await message.reply({
    content: `chat **${cfg.enabled ? "on" : "off"}** · random chance ${(cfg.chance * 100).toFixed(1)}% · cooldown ${Math.round(cfg.cooldownSec / 60)} min · servers: ${names}`,
    allowedMentions: { parse: [], repliedUser: false },
  });
  return true;
}

module.exports = function setupChat(client) {
  const lastRandom = new Map(); // channelId -> ms
  const busy = new Set(); // channelIds currently generating
  let lastLLM = 0;

  const warm = (cfg) => {
    lastLLM = Date.now();
    callLLM({ ...cfg, maxTokens: 1 }, [{ role: "user", content: "hi" }]).catch(() => {});
  };

  client.on("messageCreate", async (message) => {
    try {
      if (!message.guild || message.author.bot) return;
      const cfg = loadCfg();

      if (message.author.id === cfg.owner && /^jumbo\s+(chat|chance|cooldown|server|status)\b/i.test(message.content)) {
        if (await handleOwnerCommand(message, cfg)) return;
      }
      if (!cfg.enabled || !cfg.guilds.includes(message.guild.id)) return;
      if (!message.content && !message.attachments.size) return;

      const mentioned = message.mentions.users.has(client.user.id);
      let repliedToMe = false;
      if (message.reference?.messageId) {
        const ref = await message.fetchReference().catch(() => null);
        repliedToMe = ref?.author?.id === client.user.id;
      }
      const direct = mentioned || repliedToMe;

      // Keep the model warm while people are chatting (it unloads after 15 idle minutes).
      if (Date.now() - lastLLM > 13 * 60 * 1000) warm(cfg);

      if (!direct) {
        const last = lastRandom.get(message.channel.id) || 0;
        if (Date.now() - last < cfg.cooldownSec * 1000) return;
        if (Math.random() >= cfg.chance) return;
        lastRandom.set(message.channel.id, Date.now());
      }
      if (busy.has(message.channel.id)) return;
      busy.add(message.channel.id);

      message.channel.sendTyping().catch(() => {});
      const typing = setInterval(() => message.channel.sendTyping().catch(() => {}), 8000);
      try {
        const reply = await buildReply(client, cfg, message);
        lastLLM = Date.now();
        if (reply) {
          await message.reply({ content: reply, allowedMentions: { parse: [], repliedUser: true } });
          console.log(`chat: replied in ${message.guild.name} #${message.channel.name} (${direct ? "direct" : "random"})`);
        }
      } finally {
        clearInterval(typing);
        busy.delete(message.channel.id);
      }
    } catch (err) {
      console.error("chat error:", err.message);
    }
  });
};

module.exports.buildReply = buildReply;
module.exports.loadCfg = loadCfg;
