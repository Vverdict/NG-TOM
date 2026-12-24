// IDP panel (!idppanel): IDP -> WOW / WW -> match -> description -> preview
// -> Send, with Undo for 1 minute.
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
  ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle,
} = require('discord.js');
const { getGuildStore, saveGuildStore } = require('./storage');
const { canManageBot, hasTournamentAdminRole, isAllowedUser } = require('./access');
const { formatTime } = require('./group-schedule');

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
      .setDescription('For **WOW** and **WW** matches. Press **IDP**, choose **WOW** or **WW**, pick the match, write the IDP description and press **Send**.')],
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
        out.push({ value: `${tid}|${n}|${key}`, kind: t.kind, tournament: t.name, roundName, key,
          label: `${t.name} · ${roundName} · Group ${key}`.slice(0, 100), group });
      }
    }
  }
  return out;
}

const kindPicker = () => ({
  content: '**WOW or WW?**', embeds: [],
  components: [row(button('idp:kind:wow', 'WOW', ButtonStyle.Primary), button('idp:kind:ww', 'WW', ButtonStyle.Danger))],
});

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
  const back = button('idp:back', 'Back', ButtonStyle.Secondary);
  if (!all.length) {
    return { content: `❌ No ${kind.toUpperCase()} group has both teams and a channel yet.`, embeds: [], components: [row(back)] };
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
    embeds: [], components: [row(menu), row(...nav, back)],
  };
}

const matchesOf = (group) => (group.schedule && group.schedule.matches && group.schedule.matches.length
  ? group.schedule.matches : [{}, {}, {}, {}]);
const findGroup = (guildId, value) => listGroups(guildId).find(g => g.value === value);
const idpEmbed = (s) => new EmbedBuilder().setColor(0x57F287)
  .setTitle(`🔑 Match ${s.match + 1} IDP${s.map ? ` · ${s.map}` : ''}`)
  .setDescription(s.text);
const gone = (interaction) => interaction.update({ content: '❌ This has expired. Press **IDP** again.', embeds: [], components: [] });

async function handle(interaction) {
  const [, action, arg, extra] = interaction.customId.split(':');
  const { guildId, user } = interaction;
  if (!canSendIdp(interaction.member)) {
    return interaction.reply({ content: '🚫 You are not allowed to send IDP.', flags: MessageFlags.Ephemeral });
  }

  if (action === 'start') {
    return interaction.reply({ ...kindPicker(), flags: MessageFlags.Ephemeral });
  }
  if (action === 'back') return interaction.update(kindPicker());
  if (action === 'kind') return interaction.update(matchPicker(guildId, arg, 0));
  if (action === 'page') return interaction.update(matchPicker(guildId, arg, Number(extra)));

  if (action === 'match') {
    const [tid, n, key, index] = interaction.values[0].split('|');
    const found = findGroup(guildId, `${tid}|${n}|${key}`);
    if (!found) return gone(interaction);
    const match = Number(index);
    const map = (matchesOf(found.group)[match] || {}).map || null;
    sessions.set(user.id, { value: found.value, match, map, sent: (sessions.get(user.id) || {}).sent });
    const field = new TextInputBuilder().setCustomId('text').setLabel('IDP description')
      .setStyle(TextInputStyle.Paragraph).setMaxLength(4000).setRequired(true)
      .setPlaceholder('Room ID, password, start time…');
    return interaction.showModal(new ModalBuilder().setCustomId('idp:form')
      .setTitle(`Match ${match + 1} IDP`).addComponents(row(field)));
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

  if (action === 'form') {
    const text = interaction.fields.getTextInputValue('text').trim();
    if (!text) {
      return interaction.reply({ content: '❌ The description is empty. Select the match again.', flags: MessageFlags.Ephemeral });
    }
    Object.assign(s, { text, ready: true });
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
