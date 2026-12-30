// actions.js: lets Jumbo's chat AI run real bot commands (as the person who asked).
// Each tool maps to an existing slash command, executed with a fake "interaction" built from
// the Discord message, so the command's own checks (voice channel, limits) still apply.
const fs = require("fs");
const path = require("path");
const { MessageFlags } = require("discord.js");

const HISTORY_DIR = "/root/jumbo-history";
const GACHI = /♂|gachi|right\s*♂?\s*version|right ver\b/i;
// Discord renames: old embed name -> current username
const ALIASES = { "el retard": "dont_be_a_hero_", Zoon: "notzoon", jet: "jet7329" };

const SEARX_URL = process.env.SEARX_URL || "http://10.0.20.122:8081/search";
// Tools whose result is fed back to the model (instead of being an action in Discord).
const INFO_TOOLS = new Set(["web_search"]);

const TOOLS = [
  fn("web_search", "Search the web (news, sports scores, rosters, stats, current events, anything you are not sure about). Returns result snippets.",
    { query: { type: "string" } }, ["query"]),
  fn("play_song", "Play a song (search text or link) in the requester's voice channel. Set up_next to put it next in the queue instead of at the end.",
    { query: { type: "string" }, up_next: { type: "boolean" } }, ["query"]),
  fn("play_greatest_hits", "ONLY for favourites/most played/top songs: queue the all-time MOST requested songs from Jumbo's history. who = 'me' (the requester), 'server' (everyone), 'gachi' (♂ right version tracks), or a username.",
    { who: { type: "string" }, count: { type: "integer", description: "1-5, default 1" } }, ["who"]),
  fn("play_new_songs", "Queue songs nobody here has requested before (something new, never heard, discover, random, deep cuts). style = what to look for, e.g. 'gachi right version remix', 'drake deep cuts', '80s synthwave'.",
    { style: { type: "string" }, count: { type: "integer", description: "1-5, default 3" } }, ["style"]),
  fn("skip_song", "Skip the current song.", {}),
  fn("stop_music", "Stop playback and clear the queue.", {}),
  fn("toggle_loop", "Turn looping of the current song on/off.", {}),
  fn("show_queue", "Show the song queue.", {}),
  fn("remove_from_queue", "Remove a song from the queue by its position number.", { number: { type: "integer" } }, ["number"]),
  fn("say_in_voice", "Join the requester's voice channel and say text out loud (text-to-speech, max 200 chars).", { text: { type: "string" } }, ["text"]),
  fn("create_poll", "Create a poll in this channel.", {
    question: { type: "string" }, options: { type: "array", items: { type: "string" } },
    duration_minutes: { type: "integer", description: "default 10" },
  }, ["question", "options"]),
  fn("set_reminder", "Set a reminder for the requester. Date YYYY-MM-DD and hour 0-23, Toronto time.", {
    date: { type: "string" }, hour: { type: "integer" }, text: { type: "string" },
  }, ["date", "hour", "text"]),
];

function fn(name, description, properties, required = []) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}

function isEphemeral(p) {
  return !!(p && typeof p === "object" && (p.ephemeral || (p.flags && (Number(p.flags) & Number(MessageFlags.Ephemeral)))));
}

// Minimal stand-in for a ChatInputCommandInteraction, backed by a normal message.
function makeInteraction(message, commandName, opts) {
  let sent = null;
  let deferEph = false;
  const send = async (p, forceEph = false) => {
    if (typeof p === "string") p = { content: p };
    const eph = forceEph || isEphemeral(p);
    const { ephemeral, flags, fetchReply, withResponse, ...rest } = p || {};
    if (eph) {
      if (!rest.embeds?.length && /^success!?$/i.test((rest.content || "").trim())) return null;
      return message.reply({ ...rest, allowedMentions: { parse: [], repliedUser: false } });
    }
    return message.channel.send({ ...rest, allowedMentions: { parse: [] } });
  };
  const i = {
    commandName, client: message.client, guild: message.guild, guildId: message.guild.id,
    channel: message.channel, channelId: message.channel.id, member: message.member, user: message.author,
    replied: false, deferred: false, fromJumboChat: true,
    isChatInputCommand: () => true, isRepliable: () => true,
    options: {
      getString: (n) => (opts[n] == null ? null : String(opts[n])),
      getInteger: (n) => (opts[n] == null || isNaN(parseInt(opts[n])) ? null : parseInt(opts[n])),
      getNumber: (n) => (opts[n] == null ? null : Number(opts[n])),
      getBoolean: (n) => (opts[n] == null ? null : !!opts[n]),
      getUser: () => null, getMember: () => null,
    },
    async reply(p) { i.replied = true; sent = await send(p); return sent; },
    async deferReply(p) { i.deferred = true; deferEph = isEphemeral(p); return null; },
    async editReply(p) {
      if (sent?.edit && !deferEph) { try { sent = await sent.edit(typeof p === "string" ? { content: p } : p); return sent; } catch {} }
      sent = await send(p, deferEph); return sent;
    },
    async deleteReply() { if (sent?.delete) await sent.delete().catch(() => {}); sent = null; },
    async followUp(p) { return send(p); },
    async fetchReply() { return sent; },
  };
  return i;
}

async function runCommand(message, name, opts) {
  const cmd = message.client.commands?.get(name);
  if (!cmd) throw new Error(`command ${name} not loaded`);
  await cmd.execute(makeInteraction(message, name, opts));
}

// ---- greatest hits from the scraped Discord history ----
let historyCache = null;
function loadHistory() {
  if (historyCache && Date.now() - historyCache.at < 6 * 3600 * 1000) return historyCache.rows;
  const rows = [];
  const seen = new Set();
  for (const f of fs.existsSync(HISTORY_DIR) ? fs.readdirSync(HISTORY_DIR) : []) {
    if (!/^requests.*\.jsonl$/.test(f)) continue;
    for (const line of fs.readFileSync(path.join(HISTORY_DIR, f), "utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const r = JSON.parse(line);
        const k = r.ts.slice(0, 19) + r.url;
        if (seen.has(k) || /^https?:/i.test(r.title)) continue;
        seen.add(k);
        r.who = ALIASES[r.requester] || r.requester;
        r.title = r.title.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
        rows.push(r);
      } catch {}
    }
  }
  historyCache = { at: Date.now(), rows };
  return rows;
}
function vid(u) { const m = String(u).match(/(?:v=|youtu\.be\/|shorts\/)([\w-]{11})/); return m ? m[1] : u; }

function topSongs(who, requester, count) {
  const rows = loadHistory();
  const w = String(who || "me").toLowerCase().replace(/^@/, "");
  let pick;
  if (w === "me" || w === "my" || w === "mine") pick = rows.filter((r) => r.who.toLowerCase() === requester.toLowerCase());
  else if (w === "server" || w === "everyone" || w === "all") pick = rows;
  else if (w.includes("gachi") || w.includes("♂")) pick = rows.filter((r) => GACHI.test(r.title));
  else pick = rows.filter((r) => r.who.toLowerCase().includes(w));
  const counts = new Map();
  for (const r of pick) {
    const k = vid(r.url);
    const c = counts.get(k) || { n: 0, url: r.url, title: r.title };
    c.n++; counts.set(k, c);
  }
  return [...counts.values()].sort((a, b) => b.n - a.n).slice(0, count);
}

async function webSearch(query) {
  const url = `${SEARX_URL}?q=${encodeURIComponent(String(query).slice(0, 200))}&format=json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) return `search failed (HTTP ${res.status})`;
  const data = await res.json();
  const top = (data.results || []).slice(0, 6).map((r, i) => {
    const date = r.publishedDate ? ` (${String(r.publishedDate).slice(0, 10)})` : "";
    return `${i + 1}. ${r.title}${date} <${r.url}>: ${String(r.content || "").replace(/\s+/g, " ").slice(0, 300)}`;
  });
  const answers = (data.answers || []).map((a) => "answer: " + (a.answer || a)).slice(0, 2);
  return [...answers, ...top].join("\n") || "no results";
}

// YouTube search via the bundled yt-dlp (flat list: ids + titles only, no downloads).
const { execFile } = require("child_process");
const YTDLP = path.join(__dirname, "node_modules/youtube-dl-exec/bin/yt-dlp");
function ytSearch(query, n = 25) {
  return new Promise((resolve) => {
    execFile(YTDLP, [`ytsearch${n}:${query}`, "--flat-playlist", "--no-warnings", "--print", "%(id)s\t%(title)s\t%(duration)s"],
      { timeout: 45000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        resolve(String(stdout || "").split("\n").map((l) => l.split("\t")).filter((p) => p[0] && p[0].length === 11)
          .map(([id, title, dur]) => ({ id, title, secs: parseFloat(dur) || 0 })));
      });
  });
}

async function newSongs(style, count) {
  const heard = new Set(loadHistory().map((r) => vid(r.url)));
  const found = await ytSearch(style, 30);
  // skip anything already requested here, very long videos (mixes/compilations) and shorts
  const fresh = found.filter((v) => !heard.has(v.id) && (!v.secs || (v.secs > 60 && v.secs < 600)));
  for (let i = fresh.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [fresh[i], fresh[j]] = [fresh[j], fresh[i]]; }
  return fresh.slice(0, count);
}

// ---- dispatcher ----
async function runTool(message, name, args) {
  const a = args || {};
  switch (name) {
    case "web_search":
      return webSearch(a.query || "");
    case "play_song":
      if (!a.query) return "no song given";
      await runCommand(message, a.up_next ? "next" : "play", { search: String(a.query).slice(0, 200) });
      return `queued "${a.query}"`;
    case "play_greatest_hits": {
      const count = Math.max(1, Math.min(5, parseInt(a.count) || 1));
      const songs = topSongs(a.who, message.author.username, count);
      if (!songs.length) return `no request history found for "${a.who}"`;
      if (!message.member?.voice?.channelId) { await message.reply({ content: "get in a voice channel first", allowedMentions: { parse: [], repliedUser: false } }); return "requester not in voice"; }
      for (const s of songs) await runCommand(message, "play", { search: s.url });
      return "queued: " + songs.map((s) => `${s.title} (${s.n} requests)`).join("; ");
    }
    case "play_new_songs": {
      const count = Math.max(1, Math.min(5, parseInt(a.count) || 3));
      if (!message.member?.voice?.channelId) { await message.reply({ content: "get in a voice channel first", allowedMentions: { parse: [], repliedUser: false } }); return "requester not in voice"; }
      const songs = await newSongs(String(a.style || "music").slice(0, 120), count);
      if (!songs.length) return `couldn't find anything new for "${a.style}"`;
      for (const s of songs) await runCommand(message, "play", { search: `https://www.youtube.com/watch?v=${s.id}` });
      return "queued new: " + songs.map((s) => s.title).join("; ");
    }
    case "skip_song": await runCommand(message, "skip", {}); return "skipped";
    case "stop_music": await runCommand(message, "stop", {}); return "stopped";
    case "toggle_loop": await runCommand(message, "loop", {}); return "loop toggled";
    case "show_queue": await runCommand(message, "queue", {}); return "queue shown";
    case "remove_from_queue": await runCommand(message, "delete", { number: a.number }); return `removed #${a.number}`;
    case "say_in_voice":
      await runCommand(message, "tts", { text: String(a.text || "").slice(0, 200) }); return "spoke in voice";
    case "create_poll": {
      const opts = (Array.isArray(a.options) ? a.options : String(a.options || "").split(",")).map((s) => String(s).trim()).filter(Boolean).slice(0, 10);
      if (!a.question || opts.length < 2) return "poll needs a question and 2+ options";
      await runCommand(message, "poll", { question: String(a.question).slice(0, 200), options: opts.join(","), duration: Math.max(1, Math.min(1440, parseInt(a.duration_minutes) || 10)), single_vote: false });
      return "poll created";
    }
    case "set_reminder":
      await runCommand(message, "reminder", { date: String(a.date), hour: Math.max(0, Math.min(23, parseInt(a.hour) || 0)), text: String(a.text || "").slice(0, 500) });
      return "reminder set";
    default:
      return `unknown action ${name}`;
  }
}

module.exports = { TOOLS, INFO_TOOLS, runTool, topSongs, webSearch, newSongs };
