// .exe — two embeds: every command, then live info about the bot.
const os = require('os');
const fs = require('fs');
const { EmbedBuilder, version: djsVersion } = require('discord.js');
const { canManageBot, isAllowedUser } = require('./access');

const gb = bytes => `${(bytes / 1024 ** 3).toFixed(2)} GB`;
const mb = bytes => `${(bytes / 1024 ** 2).toFixed(0)} MB`;

function storage() {
  try {
    const s = fs.statfsSync(__dirname);
    return `${gb((s.blocks - s.bfree) * s.bsize)} / ${gb(s.blocks * s.bsize)}`;
  } catch { return 'Not available'; }
}

function uptime(seconds) {
  const d = Math.floor(seconds / 86400), h = Math.floor(seconds / 3600) % 24, m = Math.floor(seconds / 60) % 60;
  return `${d}d ${h}h ${m}m`;
}

async function run(message) {
  if (!isAllowedUser(message.author.id) && !canManageBot(message.member)) {
    return message.reply('🚫 Only admins and allowed users can use `.exe`.');
  }
  const { client } = message;
  const commands = [...new Set(client.prefixCommands.values())].sort((a, b) => a.name.localeCompare(b.name));
  const line = (name, text) => `**\`${name}\`** · ${String(text || '').slice(0, 60)}`;
  const prefix = process.env.PREFIX || '!';
  const prefixList = commands.map(c => line(`${prefix}${c.name}`, (c.description || '').split(' — ')[0].split(' (usage')[0]));
  // Forms of the commands above that do something different.
  prefixList.push(
    line(`${prefix}tournament 2`, 'WoW and Weekly War tournaments'),
    line(`${prefix}idppanel wow | ww`, 'Post the WoW or WW IDP panel'),
    line(`${prefix}staff role @role`, 'Set which role is tracked as staff'),
    line(`${prefix}staff activity`, 'Activity export buttons'),
    line(`${prefix}staffreport daily`, 'Active, inactive and leave list'),
  );
  const slashList = [...client.commands.values()].flatMap(c => {
    const d = c.data.toJSON();
    const subs = (d.options || []).filter(o => o.type === 1);
    return subs.length ? subs.map(o => line(`/${d.name} ${o.name}`, o.description)) : [line(`/${d.name}`, d.description)];
  }).sort();
  const dotList = [line('.exe', 'Commands and bot information'), line('.join', 'Join your voice channel (owner)'), line('.disconnect', 'Leave the voice channel (owner)')];

  const guilds = [...client.guilds.cache.values()];
  const cpus = os.cpus();
  const field = (name, lines) => ({ name, value: lines.join('\n'), inline: true });

  // Each embed holds up to 4096 characters, so long lists continue in another.
  const pages = (title, lines) => {
    const out = [''];
    for (const l of lines) {
      if (out[out.length - 1].length + l.length > 4000) out.push('');
      out[out.length - 1] += `${l}\n`;
    }
    return out.map((text, i) => new EmbedBuilder().setColor(0x5865F2)
      .setTitle(i ? `${title} (cont.)` : title).setDescription(text));
  };
  const help = [
    ...pages(`⌘ Prefix Commands ( ${prefix} )`, prefixList),
    ...pages('⌘ Slash Commands ( / )', slashList),
    ...pages('⌘ Dot Commands ( . )', dotList),
  ];

  const info = new EmbedBuilder().setColor(0x2B2D31)
    .setTitle(`◈ ${client.user.username} · System Info`)
    .setThumbnail(client.user.displayAvatarURL())
    .addFields(
      field('🌐 Reach', [`Servers: **${guilds.length}**`, `Members: **${guilds.reduce((n, g) => n + g.memberCount, 0)}**`, `Channels: **${client.channels.cache.size}**`]),
      field('⚡ Status', [`Ping: **${client.ws.ping} ms**`, `Uptime: **${uptime(process.uptime())}**`, `Commands: **${prefixList.length + slashList.length + dotList.length}**`]),
      field('🧠 CPU', [`Cores: **${cpus.length}**`, `Load: **${os.loadavg()[0].toFixed(2)}**`, `${(cpus[0]?.model || 'Unknown').trim()}`]),
      field('💾 Memory', [`Bot: **${mb(process.memoryUsage().rss)}**`, `Host: **${gb(os.totalmem() - os.freemem())} / ${gb(os.totalmem())}**`]),
      field('🗄️ Storage', [`**${storage()}**`]),
      field('🛠️ Software', [`Node: **${process.version}**`, `discord.js: **v${djsVersion}**`, `OS: **${os.type()} ${os.arch()}**`]),
    )
    .setFooter({ text: '</> 𝐒𝐡𝐚𝐝𝐲' })
    .setTimestamp();

  // One embed per message keeps every message under Discord's size limit.
  for (const embed of [...help, info]) await message.channel.send({ embeds: [embed] });
}

module.exports = { run };
