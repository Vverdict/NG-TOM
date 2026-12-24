// IDP panels (!idppanel wow / !idppanel ww): IDP -> match -> Room ID and
// password -> preview -> Send, with Undo for 1 minute. The message text is a
// saved format per panel, edited with the Configure button.
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
  ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { getGuildStore, saveGuildStore } = require('./storage');
const { isAllowedUser } = require('./access');
const { formatTime } = require('./group-schedule');

const UNDO_MS = 60 * 1000;
const sessions = new Map(); // userId -> the IDP being prepared

// Only the panel's role, plus ALLOWED_USER_IDS (Railway -> Variables).
const PANEL_ROLES = { ww: '1575221512674480238', wow: '1581203799375216671' };

function canSendIdp(member, kind) {
  if (!member) return false;
  return isAllowedUser(member.id) || Boolean(PANEL_ROLES[kind] && member.roles.cache.has(PANEL_ROLES[kind]));
}

const denied = (interaction, kind) => interaction.reply({
  content: `🚫 You need <@&${PANEL_ROLES[kind]}> to use the ${kind.toUpperCase()} IDP panel.`,
  allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral,
});

const button = (id, label, style, disabled = false) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
const row = (...items) => new ActionRowBuilder().addComponents(...items);

// In a format, {Time} is the start time and {time} (small t) is the no-kick time.
const WW_FORMAT = "NOBLE WEEKLY WAR 🚀 \n\n> **MATCH :- {match}**\n\n* **ID : {I'd}**\n* **PASS : {pass}**\n* **MAP :{Map}**\n\n**⚠️ START TIME :- {Time}**\n**⚠️ NO KICK REQUEST AFTER :- {time}**\n\n> ♨️ JOIN 4 MINUTES BEFORE START TIME\n> ♨️ RAW POV COMPULSORY\n> ♨️ RESULTS SS IS COMPULSORY \n> ♨️ EMERGENCY PICKUP / SELF AID / MORTAR / PANZERFRAUST / FLAIR GUN NOT ALLOWED\n> ♨️ USING THIS WILL LEAD TO 0 POINTS OR DISQUALIFICATION\n> ♨️ **[JOIN VC FOR KICK REQUEST](https://discord.com/channels/1538500688038994040/1573675376457158718)**";
const WOW_FORMAT = "NOBLE WOW BATTLE\n\nID : {I'd}\nPASS : {pass}\nSTART : {start}\n\n**RESULT SS IS COMPULSORY**\n**RAW POV IS COMPULSORY**";
// The first built-in format. A saved copy of it is ignored.
const OLD_FORMAT = '**Room ID:** {roomid}\n**Password:** {password}\n**Start Time:** {start}\n**Map:** {map}';
function getFormat(guildId, kind) {
  const saved = (getGuildStore(guildId).settings.idpFormats || {})[kind];
  if (saved && saved.replace(/\r/g, '').trim() !== OLD_FORMAT) return saved;
  return kind === 'wow' ? WOW_FORMAT : WW_FORMAT;
}
// {I'd} / {id} / {roomid} and {pass} / {password} mean the same thing.
const ID_TAG = /\{(roomid|i['’]?d)\}/i;
const PASS_TAG = /\{(pass|password)\}/i;

function setFormat(guildId, kind, format) {
  const store = getGuildStore(guildId);
  store.settings.idpFormats = { ...store.settings.idpFormats, [kind]: format };
  saveGuildStore(guildId, store);
}

const canConfigure = (member) => Boolean(member && isAllowedUser(member.id));

function buildPanelPayload(kind) {
  const name = kind.toUpperCase();
  return {
    embeds: [new EmbedBuilder().setTitle(`🔑 ${name} IDP Panel`).setColor(0x5865F2)
      .setDescription('**IDP** — pick the match, enter the Room ID and password, then **Send**.\n**Configure** — edit the message format.')],
    components: [row(
      button(`idp:start:${kind}`, 'IDP', ButtonStyle.Success),
      button(`idp:config:${kind}`, 'Configure', ButtonStyle.Secondary),
    )],
  };
}

// Every WOW / WW group that has a channel and at least one team.
function listGroups(guildId) {
  const out = [];
  for (const [tid, t] of Object.entries(getGuildStore(guildId).tournaments || {})) {
    if (t.kind !== 'wow' && t.kind !== 'ww') continue;
    const rounds = [[1, t.groups]];
    for (const [n, r] of Object.entries(t.rounds || {})) if (Number(n) > 1) rounds.push([Number(n), r.groups]);
    for (const [n, groups] of rounds) {
      for (const [key, group] of Object.entries(groups || {})) {
        if (!group.channelId || !(group.teams || []).length) continue;
        const roundName = (t.rounds && t.rounds[n] && t.rounds[n].displayName) || `Round ${n}`;
        out.push({ value: `${tid}|${n}|${key}`, kind: t.kind, tournament: t.name, roundName, key,
          label: `${t.name} · ${roundName} · Group ${key}`.slice(0, 100), group });
      }
    }
  }
  return out;
}

// Every match of every WOW (or WW) group, 25 per page.
function matchPicker(guildId, kind, page) {
  const all = listGroups(guildId).filter(g => g.kind === kind).flatMap(g => matchesOf(g.group).map((m, i) => ({
    label: `${g.roundName} · Group ${g.key} · Match ${i + 1}`.slice(0, 100),
    description: [
      m.idp || m.start ? `IDP ${m.idp ? formatTime(m.idp) : 'TBD'} · Start ${m.start ? formatTime(m.start) : 'TBD'}` : 'Time not set',
      m.map, g.tournament,
    ].filter(Boolean).join(' · ').slice(0, 100),
    value: `${g.value}|${i}`,
  })));
  if (!all.length) {
    return { content: `❌ No ${kind.toUpperCase()} group has both teams and a channel yet.`, embeds: [], components: [] };
  }
  const pages = Math.ceil(all.length / 25);
  const p = Math.min(Math.max(page, 0), pages - 1);
  const menu = new StringSelectMenuBuilder().setCustomId('idp:match').setPlaceholder('Select match')
    .addOptions(all.slice(p * 25, p * 25 + 25));
  const nav = pages > 1 ? [
    button(`idp:page:${kind}:${p - 1}`, 'Previous', ButtonStyle.Secondary, p === 0),
    button(`idp:page:${kind}:${p + 1}`, 'Next', ButtonStyle.Secondary, p === pages - 1),
  ] : [];
  return {
    content: `**${kind.toUpperCase()} matches**${pages > 1 ? ` (page ${p + 1}/${pages})` : ''}`,
    embeds: [], components: nav.length ? [row(menu), row(...nav)] : [row(menu)],
  };
}

const matchesOf = (group) => (group.schedule && group.schedule.matches && group.schedule.matches.length
  ? group.schedule.matches : [{}, {}, {}, {}]);
const findGroup = (guildId, value) => listGroups(guildId).find(g => g.value === value);
// The format's first line is the embed title, with "Match N IDP" just below it.
function idpEmbed(s) {
  const [heading, ...rest] = s.text.trim().split('\n');
  const matchLine = `### <:e9471b108294cc91412ac35bf9a97ba7:1585518699681546421> Match ${s.match + 1} IDP${s.map ? ` · ${s.map}` : ''}`;
  return new EmbedBuilder().setColor(0x57F287)
    .setTitle(heading.replace(/^[>#\s]+/, '').slice(0, 256) || 'IDP')
    .setDescription([matchLine, ...rest].join('\n').slice(0, 4096))
    .setFooter({ text: '</> 𝐒𝐡𝐚𝐝𝐲' });
}
const gone = (interaction) => interaction.update({ content: '❌ This has expired. Press **IDP** again.', embeds: [], components: [] });

// The message before sending: Send it as it is, or Configure the format first.
function previewPayload(interaction, s, found) {
  s.text = getFormat(interaction.guildId, found.kind)
    .replace(/\{(roomid|i['’]?d|password|pass|start|map|match|time)\}/gi, (_, tag) => {
      if (tag === 'time') return s.values.nokick;
      const name = tag.toLowerCase();
      if (name === 'time') return s.values.start;
      if (name === 'start' || name === 'map' || name === 'match') return s.values[name];
      return name.startsWith('pass') ? s.values.password : s.values.roomid;
    });
  s.ready = true;
  const buttons = [button('idp:send', 'Send', ButtonStyle.Success)];
  if (canConfigure(interaction.member)) buttons.push(button(`idp:config:${found.kind}:preview`, 'Configure', ButtonStyle.Primary));
  buttons.push(button('idp:cancel', 'Cancel', ButtonStyle.Secondary));
  return {
    content: `Send this to <#${found.group.channelId}> (**${found.label}**)?`,
    embeds: [idpEmbed(s)],
    components: [row(...buttons)],
  };
}

// WoW (all rounds) and Weekly War Round 1: the group chat opens by itself
// after the last match's IDP.
const AUTO_OPEN_MS = 7 * 60 * 1000;

// Every round's groups: [[roundNumber, groups], ...]
const roundsOf = (t) => [[1, t.groups || {}], ...Object.entries(t.rounds || {})
  .filter(([n]) => Number(n) > 1).map(([n, r]) => [Number(n), r.groups || {}])];
const groupAt = (t, n, key) => roundsOf(t).find(([round]) => round === Number(n))[1][key];

function scheduleAutoOpen(guildId, value, messageId) {
  const [tid, n, key] = value.split('|');
  const store = getGuildStore(guildId);
  const group = groupAt(store.tournaments[tid], n, key);
  group.autoOpenAt = Date.now() + AUTO_OPEN_MS;
  group.autoOpenMessageId = messageId;
  saveGuildStore(guildId, store);
}

function cancelAutoOpen(guildId, messageId) {
  const store = getGuildStore(guildId);
  for (const t of Object.values(store.tournaments || {})) {
    for (const [, groups] of roundsOf(t)) {
      for (const group of Object.values(groups)) {
        if (group.autoOpenMessageId === messageId) delete group.autoOpenAt;
      }
    }
  }
  saveGuildStore(guildId, store);
}

async function autoOpenGroup(guild, tid, n, key) {
  const { setGroupChatOpen, buildTournamentGroupAdminPanelPayload } = require('./tournament-wizard-handlers');
  let store = getGuildStore(guild.id);
  let group = groupAt(store.tournaments[tid], n, key);
  const wasOpen = group.chatOpen;
  const channel = await guild.channels.fetch(group.channelId).catch(() => null);
  const result = wasOpen || !channel ? null : await setGroupChatOpen(guild, channel, group, true, 'auto open after last IDP');

  store = getGuildStore(guild.id); // may have changed while waiting
  group = groupAt(store.tournaments[tid], n, key);
  delete group.autoOpenAt;
  if (result && !result.error) group.chatOpen = true;
  saveGuildStore(guild.id, store);
  if (!result || result.error) return;

  if (group.adminPanelMessageId) { // switch the panel button to Close
    const panel = await channel.messages.fetch(group.adminPanelMessageId).catch(() => null);
    if (panel) await panel.edit(buildTournamentGroupAdminPanelPayload(store.tournaments[tid], n, key)).catch(() => {});
  }
  const note = await channel.send(`🔓 **Group ${key} is now OPEN** — players can chat and send files.`).catch(() => null);
  if (note) setTimeout(() => note.delete().catch(() => {}), 5000);
}

// Times are saved with the group, so a restart doesn't lose them.
function startAutoOpen(client) {
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    for (const guild of client.guilds.cache.values()) {
      try {
        const tournaments = Object.entries(getGuildStore(guild.id).tournaments || {});
        for (const [tid, t] of tournaments) {
          if (t.kind !== 'wow' && t.kind !== 'ww') continue;
          for (const [n, groups] of roundsOf(t)) {
            for (const [key, group] of Object.entries(groups)) {
              if (group.autoOpenAt && group.autoOpenAt <= Date.now()) await autoOpenGroup(guild, tid, n, key);
            }
          }
        }
      } catch (err) {
        console.error(`[idp] auto open failed: ${err.message}`);
      }
    }
    busy = false;
  }, 30 * 1000);
}

async function handle(interaction) {
  const [, action, arg, extra] = interaction.customId.split(':');
  const { guildId, user } = interaction;

  if (action === 'config' || action === 'saveconfig') {
    if (!canConfigure(interaction.member)) {
      return interaction.reply({ content: '🚫 Only allowed users can change the format.', flags: MessageFlags.Ephemeral });
    }
    if (action === 'config') {
      const field = new TextInputBuilder().setCustomId('format').setLabel("Use {I'd} {pass} {match} {Time} {time}")
        .setStyle(TextInputStyle.Paragraph).setMaxLength(3500).setRequired(true).setValue(getFormat(guildId, arg));
      return interaction.showModal(new ModalBuilder().setCustomId(`idp:saveconfig:${arg}${extra ? `:${extra}` : ''}`)
        .setTitle(`${arg.toUpperCase()} IDP format`).addComponents(row(field)));
    }
    const format = interaction.fields.getTextInputValue('format').trim();
    if (!ID_TAG.test(format) || !PASS_TAG.test(format)) {
      return interaction.reply({ content: '❌ Not saved. The format needs both {I\'d} and {pass}.', flags: MessageFlags.Ephemeral });
    }
    setFormat(guildId, arg, format);
    if (extra === 'preview') {
      const current = sessions.get(user.id);
      const group = current && current.values && findGroup(guildId, current.value);
      if (!group) return gone(interaction);
      return interaction.update(previewPayload(interaction, current, group));
    }
    return interaction.reply({ content: `✅ ${arg.toUpperCase()} format saved.`, flags: MessageFlags.Ephemeral });
  }

  if (action === 'start') {
    if (arg !== 'wow' && arg !== 'ww') {
      return interaction.reply({ content: '❌ This panel is old. Post a new one with `!idppanel wow` or `!idppanel ww`.', flags: MessageFlags.Ephemeral });
    }
    if (!canSendIdp(interaction.member, arg)) return denied(interaction, arg);
    return interaction.reply({ ...matchPicker(guildId, arg, 0), flags: MessageFlags.Ephemeral });
  }
  if (action === 'page') {
    if (!canSendIdp(interaction.member, arg)) return denied(interaction, arg);
    return interaction.update(matchPicker(guildId, arg, Number(extra)));
  }

  if (action === 'match') {
    const [tid, n, key, index] = interaction.values[0].split('|');
    const found = findGroup(guildId, `${tid}|${n}|${key}`);
    if (!found) return gone(interaction);
    if (!canSendIdp(interaction.member, found.kind)) return denied(interaction, found.kind);
    const match = Number(index);
    const info = matchesOf(found.group)[match] || {};
    sessions.set(user.id, { value: found.value, match, info, map: info.map || null, sent: (sessions.get(user.id) || {}).sent });
    const field = (id, label) => row(new TextInputBuilder().setCustomId(id).setLabel(label)
      .setStyle(TextInputStyle.Short).setMaxLength(40).setRequired(true));
    const fields = [field('roomId', 'Room ID'), field('pass', 'Password')];
    const format = getFormat(guildId, found.kind);
    if (/\{map\}/i.test(format)) { // filled in from the schedule, can be changed
      const map = new TextInputBuilder().setCustomId('map').setLabel('Map')
        .setStyle(TextInputStyle.Short).setMaxLength(40).setRequired(false);
      if (info.map) map.setValue(info.map);
      fields.push(row(map));
    }
    if (format.includes('{time}')) fields.push(field('nokick', 'No kick request after (time)'));
    return interaction.showModal(new ModalBuilder().setCustomId('idp:form')
      .setTitle(`Match ${match + 1} IDP`).addComponents(...fields));
  }

  const s = sessions.get(user.id);
  if (action === 'undo') {
    const sent = s && s.sent && s.sent.get(arg);
    if (!sent || Date.now() - sent.createdTimestamp > UNDO_MS) {
      return interaction.update({ content: '⌛ The 1 minute undo time is over.', embeds: [], components: [] });
    }
    await interaction.deferUpdate();
    const ok = await sent.delete().then(() => true, () => false);
    if (ok) { s.sent.delete(arg); cancelAutoOpen(guildId, arg); }
    return interaction.editReply(ok
      ? { content: '↩️ IDP removed from the group channel.', embeds: [], components: [] }
      : { content: '❌ Could not remove it. Delete the message in the group channel.' });
  }
  if (!s) return gone(interaction);
  const found = findGroup(guildId, s.value);
  if (!found) return gone(interaction);
  if (!canSendIdp(interaction.member, found.kind)) return denied(interaction, found.kind);

  if (action === 'form') {
    const get = (id) => interaction.fields.getTextInputValue(id).replace(/`/g, '').trim();
    if (!get('roomId') || !get('pass')) {
      return interaction.reply({ content: '❌ Room ID and password are needed. Select the match again.', flags: MessageFlags.Ephemeral });
    }
    if (interaction.fields.fields?.has('map')) s.map = get('map') || null;
    s.values = {
      roomid: get('roomId'), password: get('pass'), match: String(s.match + 1),
      nokick: interaction.fields.fields?.has('nokick') ? get('nokick') : 'TBD',
      start: s.info.start ? formatTime(s.info.start) : 'TBD', map: s.map || 'TBD',
    };
    return interaction.update(previewPayload(interaction, s, found));
  }

  if (action === 'cancel') {
    s.ready = false;
    return interaction.update({ content: 'Cancelled. Nothing was sent.', embeds: [], components: [] });
  }

  if (action === 'send') {
    if (!s.ready) return gone(interaction);
    s.ready = false; // a double tap must not send twice
    await interaction.deferUpdate();
    const channel = await interaction.guild.channels.fetch(found.group.channelId).catch(() => null);
    const roleId = found.group.roleId;
    const sent = channel && await channel.send({
      content: roleId ? `<@&${roleId}>` : undefined,
      embeds: [idpEmbed(s)],
      allowedMentions: { roles: roleId ? [roleId] : [] },
    }).catch(err => { console.error(`[idp] send failed: ${err.message}`); return null; });
    if (!sent) return interaction.editReply({ content: '❌ Could not send. Check my permissions in that channel.', embeds: [], components: [] });
    console.log(`[idp] ${user.tag} sent ${found.label}`);
    if (!s.sent) s.sent = new Map();
    s.sent.set(sent.id, sent);
    if ((found.kind === 'wow' || s.value.split('|')[1] === '1') && s.match === matchesOf(found.group).length - 1) {
      scheduleAutoOpen(guildId, s.value, sent.id);
    }
    await interaction.editReply({
      content: `✅ Sent to <#${channel.id}>. You can undo for 1 minute.`,
      components: [row(button(`idp:undo:${sent.id}`, 'Undo', ButtonStyle.Danger))],
    });
    setTimeout(() => {
      if (!s.sent.delete(sent.id)) return; // already undone
      interaction.editReply({ content: `✅ Sent to <#${channel.id}>.`, components: [] }).catch(() => {});
    }, UNDO_MS).unref();
  }
}

module.exports = { buildPanelPayload, handle, canSendIdp, startAutoOpen };
