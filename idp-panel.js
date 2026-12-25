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
  return {
    embeds: [new EmbedBuilder().setTitle(`🔑 ${kind.toUpperCase()} IDP Panel`).setColor(0x5865F2)
      .setImage('attachment://idp-banner.jpg')],
    files: [{ attachment: Buffer.from(BANNER_BASE64, 'base64'), name: 'idp-banner.jpg' }],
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

// The panel image, kept in the code so no image file is needed.
const BANNER_BASE64 = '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8888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888888w8w8w0w80888888888888888888888888888888888sAU04MkM4s8M4A0888888888888888888888888888804Uco8UU848Ucoc8M4888888888888888888888888888Ys4g0EssYwwYsc4s808c08888888888888888888888880MYYAQ8wsoU8Q0Y0swEsMw8888888888888888888888888IYckIIsQQIYMo4goo08ws8U88888888888888888888880kY40Egk44E0wooAc4Y8408MU888888888888888888884c4EsQow4owYsokgk0sAY8880888888888888888888888wckI4cA8s4AQwE8IAc0Y88cwcg884888888888888w044I88UEwEkUA8cMA4U084kkQ8Qw08Q88sw88888880wkoYwcQso4Ukg0Iw48Ys8UoIAYQgsc0Ew8AQ4c888888kc44UEUE04wAco8EwIU4oIc8IsUQkEsYcc8sE4go80wUg4Mo0Esk8IkgwAMwU8IQko0Ak0wcAsYMkIgk0AgEYM4IgcM0Ms04MUo44EIoEEIE4AY8c4s8oEMc0IwAA80sgEAscs04ocw8wAgAgcEgksgMUwEcwc4kgEw80Eokswckc8o8w8wcA0U0YUo0okEQEAwgsgYoQoo84skAEA4Ukggw84gAgk48IcY40IAc0YQYM4M4skIUwsQYIgYc8UE8kUUoY4EwAsogsMUcgEo80okYggUY8cwMcYQoY0MAI44QUAgAQ4UkccMUMkUE8QcEEwAgYYIwE0IgwcEksIYAwgQEAU8AAAg0UkEQEAcgg0AooEAAYQssoY0sw4gA844I0AAM8IAQ0gAAMAMEIsMcIYEsc0Yw4AUYU4Ewo0McskIIEsIkQ0Uoc0s4wEcsIo8gs0ks44/8QAFBEBAAAAAAAAAAAAAAAAAAAAoP/aAAgBAwEBPxAVn//EABQRAQAAAAAAAAAAAAAAAAAAAKD/2gAIAQIBAT8QFZ//xAAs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';
