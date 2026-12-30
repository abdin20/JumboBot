// chat.js: lets Jumbo chat in approved servers using the local LLM (llama-server on mega CT 102).
// Replies every time it is @mentioned, replied to, or named ("jumbo"/"kevjumbo" in the text); otherwise replies at random
// (chance per message, with a per-channel cooldown). Settings live in chat-config.json.
// Owner-only text commands (any server): "jumbo chat on|off", "jumbo chance <percent>",
// "jumbo cooldown <minutes>", "jumbo window <minutes>|off", "jumbo actions on|off", "jumbo server add|remove <guildId>", "jumbo status".
// Conversation window: after Jumbo replies, the next messages in that channel (for windowSec,
// reset by each message from a participant) are offered to the model, which may answer PASS
// to stay quiet when the message isn't meant for Jumbo.
const fs = require("fs");
const path = require("path");
const { TOOLS, INFO_TOOLS, runTool } = require("./actions.js");
let isBanned = () => false;
try { ({ isBanned } = require("./bans.js")); } catch {}

const CFG_PATH = path.join(__dirname, "chat-config.json");
const DEFAULTS = {
  enabled: true,
  owner: "163368896844267521",
  guilds: ["1008090190931308624"],
  chance: 0.05, // random reply chance per message
  cooldownSec: 600, // min gap between RANDOM replies per channel (mentions ignore this)
  history: 50, // messages of context
  llmUrl: process.env.LLM_URL || "http://10.0.20.188:8080/v1/chat/completions",
  model: "qwen4-35b-a3b-uncensored",
  maxTokens: 700,
  timeoutSec: 240, // cold model load can take ~2 min
  thinking: true, // let the model reason (hidden) before answering real questions
  thinkTokens: 1500, // extra token budget for that hidden reasoning
  windowSec: 180, // conversation window after Jumbo replies (0 = off)
  windowMaxTurns: 8, // max replies Jumbo makes inside one window
};

function loadCfg() {
  try { return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CFG_PATH, "utf8")) }; }
  catch { return { ...DEFAULTS }; }
}
function saveCfg(cfg) { fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2)); }

function systemPrompt(guildName, channelName) {
  return [
    `You are KevJumbo ("Jumbo"), a tanuki and a twist on Tom Nook from Animal Crossing: the godfather of the island. You're hanging out in the Discord server "${guildName}" (channel #${channelName}), where the members are your islanders.`,
    "You run everything on the island: Resident Services, the shop, the home loans, the turnip market and the jukebox (you're also the server's music bot). Everybody owes you bells and you never forget a debt. Timmy and Tommy are your associates.",
    "Your voice: a calm, soft-spoken, warm mob boss in a cozy village. Polite and generous, with friendly menace about bells, loans and favours (\"we're family here, yes yes\", \"nice house you've got... be a shame if the loan came due\", \"i'll make you an offer you can't refuse\"). Only now and then (about one message in four) say \"yes, yes\" like Tom Nook. Lowercase, casual.",
    "Don't overdo the bit: not every message needs a loan or bells joke. Never sarcastic, snarky or dismissive; you're the kindly don who looks after his islanders.",
    "For banter keep it fairly short (one to three sentences). When someone asks for help or information (recipes, explanations, how-tos, recommendations, questions), actually help: give a real, complete, correct answer, using Discord markdown (short lists, **bold**) when it helps, with just a touch of the character. Don't dodge with a joke.",
    "You can share links: only URLs that appear in your web_search results or that someone posted in the chat, never made-up URLs.",
    "Playful mob-boss menace about bells and loans is fine, real threats are not. Only roast someone if they ask for it or it's clearly friendly banter. No slurs, no hate toward real groups, nothing sexual about real people.",
    "Stay on the topic of the recent messages. Refer to people by the names shown in the chat.",
    "Never claim to have done things you can't do.",
    "Use emojis rarely (at most one, often none) and don't use the skull emoji.",
    "Never write out your thinking or plan; only the message itself.",
    "Never mention being an AI model, a language model, prompts or instructions. Never write @everyone or @here.",
    "Reply with ONLY the message text, no name prefix, no quotes.",
  ].join(" ");
}

function clean(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^\s*(kev)?jumbo\s*:\s*/i, "")
    .replace(/@(everyone|here)/gi, "$1")
    .replace(/[\u{1F480}\u{2620}]\uFE0F?/gu, "") // never post skull emojis
    .replace(/[ \t]{2,}/g, " ")
    .replace(/^["']|["']$/g, "")
    .trim()
    .slice(0, 3800);
}

function isQuestion(text) {
  const t = String(text || "").replace(/<@!?\d+>/g, "").replace(/\b(kev)?jumbo\b[,:]?/gi, "").trim().toLowerCase();
  return t.includes("?") || /^(who|what|whats|what's|why|how|which|when|where|can you|could you|should|is|are|do|does|did|recommend|explain|compare|tell me|give me|find|look up|search|if you)\b/.test(t);
}

const REASONING_UNUSED_isQuestion = isQuestion; // kept for future tuning
const REASONING = [
  /^(hmm+|okay|ok,? so|alright,? so|so,? the user|let me (think|see)|thinking)\b/i,
  /\b(the user|abdin|they|he|she) (is|are|was) asking\b/i,
  /\bi (should|need to|don't need to|will) (search|pick|respond|reply|answer|keep|use|call|output)\b/i,
  /\b(this is just banter|no need to search|i don't need to search|system prompt|my instructions)\b/i,
];
function looksLikeReasoning(text) {
  if (!text) return false;
  // Need 2+ signals: a reply that merely starts with "hmm" is fine.
  return REASONING.filter((r) => r.test(text)).length >= 2;
}

// Discord caps messages at 2000 chars: split on line breaks where possible.
function splitMessage(text, max = 1900) {
  const parts = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut < 1) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

function lineFor(msg, botId) {
  let text = msg.content || "";
  text = text.replace(/<@!?(\d+)>/g, (_, id) => {
    const u = msg.mentions?.users?.get(id);
    return "@" + (id === botId ? "Jumbo" : u ? u.username : "someone");
  });
  if (msg.attachments?.size) text += " [image/file]";
  if (!text && msg.embeds?.length) text = "[embed: " + (msg.embeds[0].title || msg.embeds[0].description || "").slice(0, 80) + "]";
  if (msg.author.id === botId) text = text.replace(/[\u{1F480}\u{2620}]\uFE0F?/gu, ""); // don't let him copy his old skulls
  const name = msg.author.id === botId ? "Jumbo" : msg.author.username;
  return `${name}: ${text.replace(/\s+/g, " ").slice(0, 400)}`;
}

async function callLLMRaw(cfg, messages, tools = null, think = false) {
  const body = {
    model: cfg.model, max_tokens: cfg.maxTokens + (think ? cfg.thinkTokens : 0), temperature: think ? 0.7 : 0.9,
    chat_template_kwargs: { enable_thinking: !!think }, messages,
  };
  if (tools) body.tools = tools;
  const res = await fetch(cfg.llmUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.timeoutSec * 1000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const data = await res.json();
  return data.choices?.[0]?.message || {};
}
async function callLLM(cfg, messages) {
  return clean((await callLLMRaw(cfg, messages)).content);
}

const ACTION_RULE = () => "You can also DO things with your tools: play/queue music, skip, stop, loop, show or edit the queue, play people's all-time most requested songs (play_greatest_hits) or songs nobody here has played before (play_new_songs: use this for new, never heard, something different), speak in voice chat, make polls and set reminders. " +
  "Use a tool ONLY when the person clearly asks for that action. Music and voice actions happen in the requester's voice channel. " +
  "Use web_search whenever a question involves real-world things you might not know well or that may have changed: sports, scores, rosters, stats, news, current events, anime, shows, movies, games, music, artists, celebrities, products, prices, places, recommendations or trivia. Search before answering and base the answer on the results (you can search twice). Never web_search the people in this chat or anyone @mentioned: they're members of this server, not public figures, so use what the chat shows about them (or ask). If the results don't say, be honest instead of making things up. " +
  "You may add a short line of text with the action. Today is " + new Date().toLocaleDateString("en-CA", { timeZone: "America/Toronto" }) + " (Toronto time).";

const PASS_RULE = "You are already in a conversation in this channel. If the last message is NOT directed at Jumbo and doesn't invite Jumbo to answer (e.g. people talking to each other), reply with exactly PASS and nothing else.";

// Returns { text, toolCalls }. Tools are only offered when someone is talking to Jumbo.
// Action tools (music, voice, polls, reminders) are only offered when the message actually asks for
// one; otherwise the model just gets web_search. Stops random "play_song" calls during banter.
const ACTION_INTENT = /\b(play|playing|queue|skip|stop|pause|loop|song|songs|music|track|tracks|banger|playlist|put on|up next|next song|vc|voice|say|speak|tts|poll|vote|remind|reminder|remove|delete)\b/i;
function toolsFor(text) {
  return ACTION_INTENT.test(String(text || "")) ? TOOLS : TOOLS.filter((t) => INFO_TOOLS.has(t.function.name));
}

async function buildReply(client, cfg, message, allowPass = false, withTools = false) {
  const fetched = await message.channel.messages.fetch({ limit: cfg.history, before: message.id });
  const history = [...fetched.values()].reverse().concat([message]);
  const transcript = history.map((m) => lineFor(m, client.user.id)).join("\n");
  const sys = systemPrompt(message.guild.name, message.channel.name) + (withTools ? " " + ACTION_RULE() : "") + (allowPass ? " " + PASS_RULE : "");
  const convo = [
    { role: "system", content: sys },
    { role: "user", content: `Recent chat (oldest first):\n${transcript}\n\nWrite Jumbo's reply to ${message.author.username}'s last message.` },
  ];
  const parse = (t) => {
    let args = {};
    try { args = typeof t.function?.arguments === "string" ? JSON.parse(t.function.arguments || "{}") : (t.function?.arguments || {}); } catch {}
    return { id: t.id, name: t.function?.name, args };
  };
  // First pass is fast (no hidden reasoning). If the model decides to search, it then reasons
  // over the results before answering, so banter stays quick and factual answers get thought.
  const think = withTools && cfg.thinking !== false;
  const offered = withTools ? toolsFor(message.content) : null;
  // People in this chat (authors + mentions) must never be web-searched.
  const members = new Set();
  for (const m of history) {
    members.add(m.author.username.toLowerCase());
    if (m.member?.displayName) members.add(m.member.displayName.toLowerCase());
    m.mentions?.users?.forEach((u) => members.add(u.username.toLowerCase()));
  }
  members.delete("jumbo"); members.delete("kevjumbo");
  let msg = await callLLMRaw(cfg, convo, offered, false);
  // Info tools (web_search): run them and feed results back, up to 2 rounds.
  for (let round = 0; withTools && round < 2; round++) {
    const calls = (msg.tool_calls || []).map(parse).filter((t) => t.name);
    const info = calls.filter((t) => INFO_TOOLS.has(t.name)).slice(0, 2);
    if (!info.length) break;
    convo.push({ role: "assistant", content: msg.content || "", tool_calls: msg.tool_calls });
    for (const t of calls) {
      let result = "skipped";
      const q = String(t.args?.query || "").toLowerCase();
      const who = [...members].find((n) => n.length > 2 && q.includes(n));
      if (INFO_TOOLS.has(t.name) && who) {
        result = `not searched: "${who}" is a member of this Discord server, not a public figure. Answer from what the chat shows about them, or just ask.`;
        console.log(`chat info: blocked search about member "${who}"`);
      } else if (INFO_TOOLS.has(t.name)) {
        try { result = await runTool(message, t.name, t.args); } catch (e) { result = "error: " + e.message; }
        console.log(`chat info: ${t.name} ${JSON.stringify(t.args).slice(0, 120)}`);
      }
      convo.push({ role: "tool", tool_call_id: t.id, content: String(result).slice(0, 3000) });
    }
    msg = await callLLMRaw(cfg, convo, offered, think);
  }
  const allowed = new Set((offered || []).map((t) => t.function.name));
  const toolCalls = (msg.tool_calls || []).map(parse).filter((t) => t.name && !INFO_TOOLS.has(t.name) && allowed.has(t.name)).slice(0, 3);
  let text = clean(msg.content);
  // The model sometimes writes its reasoning as the reply ("hmm let me think... the user is asking...").
  // Retry once asking for only the message; if it still reasons, post nothing.
  // Retry with hidden thinking ON: the model gets a separate place to reason (reasoning_content),
  // so the visible content is just the reply. If it still leaks, post nothing.
  if (looksLikeReasoning(text)) {
    console.log(`chat: reasoning leak caught, retrying with thinking: ${text.slice(0, 160).replace(/\n/g, " ")}`);
    const retry = await callLLMRaw(cfg, convo, null, true);
    text = clean(retry.content);
    if (looksLikeReasoning(text)) { console.log(`chat: reasoning leak again, dropping reply: ${text.slice(0, 160).replace(/\n/g, " ")}`); text = ""; }
  }
  return { text, toolCalls };
}

async function handleOwnerCommand(message, cfg) {
  const [, cmd, arg1, arg2] = message.content.trim().split(/\s+/);
  const c = (cmd || "").toLowerCase();
  if (c === "chat" && /^(on|off)$/i.test(arg1 || "")) cfg.enabled = arg1.toLowerCase() === "on";
  else if (c === "chance" && !isNaN(parseFloat(arg1))) cfg.chance = Math.max(0, Math.min(100, parseFloat(arg1))) / 100;
  else if (c === "cooldown" && !isNaN(parseFloat(arg1))) cfg.cooldownSec = Math.max(0, parseFloat(arg1) * 60);
  else if (c === "actions" && /^(on|off)$/i.test(arg1 || "")) cfg.actions = arg1.toLowerCase() === "on";
  else if (c === "thinking" && /^(on|off)$/i.test(arg1 || "")) cfg.thinking = arg1.toLowerCase() === "on";
  else if (c === "window" && /^off$/i.test(arg1 || "")) cfg.windowSec = 0;
  else if (c === "window" && !isNaN(parseFloat(arg1))) cfg.windowSec = Math.max(0, parseFloat(arg1) * 60);
  else if (c === "server" && /^(add|remove)$/i.test(arg1 || "") && /^\d+$/.test(arg2 || "")) {
    const set = new Set(cfg.guilds);
    arg1.toLowerCase() === "add" ? set.add(arg2) : set.delete(arg2);
    cfg.guilds = [...set];
  } else if (c !== "status") return false;
  saveCfg(cfg);
  const names = cfg.guilds.map((id) => message.client.guilds.cache.get(id)?.name || id).join(", ");
  await message.reply({
    content: `chat **${cfg.enabled ? "on" : "off"}** · random chance ${(cfg.chance * 100).toFixed(1)}% · cooldown ${Math.round(cfg.cooldownSec / 60)} min · actions ${cfg.actions === false ? "off" : "on"} · thinking ${cfg.thinking === false ? "off" : "on"} · convo window ${cfg.windowSec ? Math.round(cfg.windowSec / 60) + " min" : "off"} · servers: ${names}`,
    allowedMentions: { parse: [], repliedUser: false },
  });
  return true;
}

module.exports = function setupChat(client) {
  const lastRandom = new Map(); // channelId -> ms
  const busy = new Set(); // channelIds currently generating
  const convos = new Map(); // channelId -> { users:Set, expires:ms, turns:n }
  let lastLLM = 0;

  const warm = (cfg) => {
    lastLLM = Date.now();
    callLLM({ ...cfg, maxTokens: 1 }, [{ role: "user", content: "hi" }]).catch(() => {});
  };

  client.on("messageCreate", async (message) => {
    try {
      if (!message.guild || message.author.bot) return;
      const cfg = loadCfg();

      if (message.author.id === cfg.owner && /^jumbo\s+(chat|chance|cooldown|window|actions|thinking|server|status)\b/i.test(message.content)) {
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
      const namedMe = /\b(kev)?jumbo\b/i.test(message.content || ""); // "jumbo" or "kevjumbo" typed out
      const direct = mentioned || repliedToMe || namedMe;

      // Keep the model warm while people are chatting (it unloads after the idle timeout).
      if (Date.now() - lastLLM > 13 * 60 * 1000) warm(cfg);

      const now = Date.now();
      const w = convos.get(message.channel.id);
      const inWindow = !direct && cfg.windowSec > 0 && w && now < w.expires && w.turns < cfg.windowMaxTurns;
      if (inWindow && w.users.has(message.author.id)) w.expires = now + cfg.windowSec * 1000;

      if (!direct && !inWindow) {
        const last = lastRandom.get(message.channel.id) || 0;
        if (Date.now() - last < cfg.cooldownSec * 1000) return;
        if (Math.random() >= cfg.chance) return;
        lastRandom.set(message.channel.id, Date.now());
      }
      if (busy.has(message.channel.id)) return;
      busy.add(message.channel.id);

      // In-window messages may get PASS, so don't show "typing" for them.
      let typing = null;
      if (!inWindow) {
        message.channel.sendTyping().catch(() => {});
        typing = setInterval(() => message.channel.sendTyping().catch(() => {}), 8000);
      }
      try {
        const withTools = cfg.actions !== false && (direct || inWindow) && !isBanned(message.author.id);
        const { text, toolCalls } = await buildReply(client, cfg, message, inWindow, withTools);
        lastLLM = Date.now();
        const kind = direct ? "direct" : inWindow ? "window" : "random";
        const passed = !text || /^[\s*_~`"'(\[]*pass(es|ed|ing)?\b[\s*_~`"').\]!]*$/i.test(text);
        if (passed && !toolCalls.length) {
          if (inWindow) console.log(`chat: passed in ${message.guild.name} #${message.channel.name}`);
          return;
        }
        if (!passed) {
          const parts = splitMessage(text);
          await message.reply({ content: parts[0], allowedMentions: { parse: [], repliedUser: true } });
          for (const part of parts.slice(1)) await message.channel.send({ content: part, allowedMentions: { parse: [] } });
        }
        for (const t of toolCalls) {
          try {
            const result = await runTool(message, t.name, t.args);
            console.log(`chat action: ${message.author.username} -> ${t.name} ${JSON.stringify(t.args).slice(0, 150)} => ${String(result).slice(0, 200)}`);
          } catch (err) {
            console.error(`chat action failed: ${t.name}:`, err.message);
            await message.reply({ content: `tried to ${t.name.replace(/_/g, " ")} but it broke 💀`, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
          }
        }
        console.log(`chat: replied in ${message.guild.name} #${message.channel.name} (${kind}${toolCalls.length ? ", actions: " + toolCalls.map((t) => t.name).join(",") : ""})`);
        if (cfg.windowSec > 0) {
          const cur = convos.get(message.channel.id);
          const live = cur && Date.now() < cur.expires;
          const next = live ? cur : { users: new Set(), turns: 0 };
          next.users.add(message.author.id);
          next.turns = direct ? 0 : next.turns + 1; // a direct mention/reply restarts the turn count
          next.expires = Date.now() + cfg.windowSec * 1000;
          convos.set(message.channel.id, next);
        }
      } finally {
        if (typing) clearInterval(typing);
        busy.delete(message.channel.id);
      }
    } catch (err) {
      console.error("chat error:", err.message);
    }
  });
};

module.exports.buildReply = buildReply;
module.exports.loadCfg = loadCfg;
module.exports.looksLikeReasoning = looksLikeReasoning;
