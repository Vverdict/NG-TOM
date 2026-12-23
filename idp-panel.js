// IDP panel (!idppanel): IDP -> group -> match -> Room ID / password / start
// time -> preview -> Send, with Undo for 1 minute.
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
  ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { getGuildStore, saveGuildStore } = require('./storage');
const { canManageBot, hasTournamentAdminRole, isAllowedUser } = require('./access');
const { formatTime, parseTimeInput } = require('./group-schedule');

const UNDO_MS = 60 * 1000;
const sessions = new Map(); // userId -> the IDP being prepared

function canSendIdp(member) {
  if (!member) return false;
  if (canManageBot(member) || hasTournamentAdminRole(member) || isAllowedUser(member.id)) return true;
  const roleId = getGuildStore(member.guild.id).settings.idpRoleId;
  return Boolean(roleId && member.roles.cache.has(roleId));
}

function setIdpRole(guildId, roleId) {
  const store = getGuildStore(guildId);
  store.settings.idpRoleId = roleId;
  saveGuildStore(guildId, store);
}

const button = (id, label, style, disabled = false) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style).setDisabled(disabled);
const row = (...items) => new ActionRowBuilder().addComponents(...items);

function buildPanelPayload() {
  return {
    embeds: [new EmbedBuilder().setTitle('🔑 IDP Panel').setColor(0x5865F2)
      .setDescription('For **WOW** and **WW** matches. Press **IDP**, pick the group and match, then enter the Room ID, password and start time.')],
    components: [row(button('idp:start', 'IDP', ButtonStyle.Success))],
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
        out.push({ value: `${tid}|${n}|${key}`, label: `${t.name} · ${roundName} · Group ${key}`.slice(0, 100), group });
      }
    }
  }
  return out;
}

function groupPicker(guildId, page) {
  const groups = listGroups(guildId);
  if (!groups.length) return { content: '❌ No WOW or WW group has both teams and a channel yet.', embeds: [], components: [] };
  const pages = Math.ceil(groups.length / 25);
  const p = Math.min(Math.max(page, 0), pages - 1);
  const menu = new StringSelectMenuBuilder().setCustomId('idp:group').setPlaceholder('Select group')
    .addOptions(groups.slice(p * 25, p * 25 + 25).map(({ label, value }) => ({ label, value })));
  const components = [row(menu)];
  if (pages > 1) {
    components.push(row(
      button(`idp:page:${p - 1}`, 'Previous', ButtonStyle.Secondary, p === 0),
      button(`idp:page:${p + 1}`, 'Next', ButtonStyle.Secondary, p === pages - 1),
    ));
  }
  return { content: `**Select group**${pages > 1 ? ` (page ${p + 1}/${pages})` : ''}`, embeds: [], components };
}

const matchesOf = (group) => (group.schedule && group.schedule.matches && group.schedule.matches.length
  ? group.schedule.matches : [{}, {}, {}, {}]);
const findGroup = (guildId, value) => listGroups(guildId).find(g => g.value === value);
const input = (id, label, value) => {
  const field = new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short)
    .setMaxLength(40).setRequired(true);
  if (value) field.setValue(value);
  return row(field);
};
const idpEmbed = (s) => new EmbedBuilder().setColor(0x57F287)
  .setTitle(`🔑 Match ${s.match + 1} IDP${s.map ? ` · ${s.map}` : ''}`)
  .addFields(
    { name: 'Room ID', value: `\`\`\`${s.roomId}\`\`\`` },
    { name: 'Password', value: `\`\`\`${s.pass}\`\`\`` },
    { name: 'Start Time', value: formatTime(s.time) },
  );
const gone = (interaction) => interaction.update({ content: '❌ This has expired. Press **IDP** again.', embeds: [], components: [] });

async function handle(interaction) {
  const [, action, arg] = interaction.customId.split(':');
  const { guildId, user } = interaction;
  if (!canSendIdp(interaction.member)) {
    return interaction.reply({ content: '🚫 You are not allowed to send IDP.', flags: MessageFlags.Ephemeral });
  }

  if (action === 'start') {
    return interaction.reply({ ...groupPicker(guildId, 0), flags: MessageFlags.Ephemeral });
  }
  if (action === 'page') return interaction.update(groupPicker(guildId, Number(arg)));

  if (action === 'group') {
    const found = findGroup(guildId, interaction.values[0]);
    if (!found) return gone(interaction);
    sessions.set(user.id, { value: found.value, sent: (sessions.get(user.id) || {}).sent });
    const menu = new StringSelectMenuBuilder().setCustomId('idp:match').setPlaceholder('Select match')
      .addOptions(matchesOf(found.group).slice(0, 25).map((m, i) => ({
        label: `Match ${i + 1}${m.start ? ` · ${formatTime(m.start)}` : ''}${m.map ? ` · ${m.map}` : ''}`,
        value: String(i),
      })));
    return interaction.update({ content: `**${found.label}**\nSelect match`, components: [row(menu)] });
  }

  const s = sessions.get(user.id);
  if (action === 'undo') {
    const sent = s && s.sent && s.sent.get(arg);
    if (!sent || Date.now() - sent.createdTimestamp > UNDO_MS) {
      return interaction.update({ content: '⌛ The 1 minute undo time is over.', embeds: [], components: [] });
    }
    await interaction.deferUpdate();
    const ok = await sent.delete().then(() => true, () => false);
    if (ok) s.sent.delete(arg);
    return interaction.editReply(ok
      ? { content: '↩️ IDP removed from the group channel.', embeds: [], components: [] }
      : { content: '❌ Could not remove it. Delete the message in the group channel.' });
  }
  if (!s) return gone(interaction);
  const found = findGroup(guildId, s.value);
  if (!found) return gone(interaction);

  if (action === 'match') {
    s.match = Number(interaction.values[0]);
    const m = matchesOf(found.group)[s.match] || {};
    s.map = m.map || null;
    return interaction.showModal(new ModalBuilder().setCustomId('idp:form').setTitle(`Match ${s.match + 1} IDP`)
      .addComponents(
        input('roomId', 'IDP (Room ID)'),
        input('pass', 'Password'),
        input('time', 'Start time (e.g. 7:10 PM)', m.start ? formatTime(m.start) : ''),
      ));
  }

  if (action === 'form') {
    const get = (id) => interaction.fields.getTextInputValue(id).replace(/`/g, '').trim();
    const time = parseTimeInput(get('time'));
    if (!time || !get('roomId') || !get('pass')) {
      return interaction.reply({ content: '❌ Check the details (time like 7:10 PM or 19:10) and select the match again.', flags: MessageFlags.Ephemeral });
    }
    Object.assign(s, { roomId: get('roomId'), pass: get('pass'), time, ready: true });
    return interaction.update({
      content: `Send this to <#${found.group.channelId}> (**${found.label}**)?`,
      embeds: [idpEmbed(s)],
      components: [row(button('idp:send', 'Send', ButtonStyle.Success), button('idp:cancel', 'Cancel', ButtonStyle.Secondary))],
    });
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
      embeds: [idpEmbed(s).setFooter({ text: `Sent by ${user.username}` })],
      allowedMentions: { roles: roleId ? [roleId] : [] },
    }).catch(err => { console.error(`[idp] send failed: ${err.message}`); return null; });
    if (!sent) return interaction.editReply({ content: '❌ Could not send. Check my permissions in that channel.', embeds: [], components: [] });
    console.log(`[idp] ${user.tag} sent ${found.label}`);
    if (!s.sent) s.sent = new Map();
    s.sent.set(sent.id, sent);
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

module.exports = { buildPanelPayload, handle, setIdpRole, canSendIdp };
