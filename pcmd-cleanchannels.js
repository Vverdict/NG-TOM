// !cleanchannels — delete channels that are not in any category, in bulk.
// Only ALLOWED_USER_IDS can use it. Nothing is deleted without confirming.
const {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder, ChannelType,
} = require('discord.js');
const { isAllowedUser } = require('./access');

const row = (...c) => new ActionRowBuilder().addComponents(...c);
const button = (id, label, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);

module.exports = {
  name: 'cleanchannels',
  description: 'Bulk delete channels that have no category',
  adminOnly: true,

  async execute(message) {
    if (!isAllowedUser(message.author.id)) return message.reply('🚫 Only allowed users can do this.');
    const { guild } = message;
    const keep = [message.channelId, guild.systemChannelId, guild.rulesChannelId, guild.publicUpdatesChannelId];
    const channels = [...(await guild.channels.fetch()).values()]
      .filter(c => c && !c.parentId && c.type !== ChannelType.GuildCategory && !keep.includes(c.id))
      .sort((a, b) => a.rawPosition - b.rawPosition);
    if (!channels.length) return message.reply('✅ No channels without a category.');

    let picked = channels.slice(0, 25);
    const menu = new StringSelectMenuBuilder().setCustomId('clean:pick').setPlaceholder('Or pick only some channels')
      .setMinValues(1).setMaxValues(picked.length)
      .addOptions(picked.map(c => ({ label: c.name.slice(0, 100), value: c.id })));
    const names = list => list.map(c => `<#${c.id}>`).join(' ').slice(0, 1700);

    const reply = await message.reply({
      content: `**${channels.length}** channels have no category:\n${names(channels)}`,
      components: [row(menu), row(
        button('clean:all', `Delete all ${channels.length}`, ButtonStyle.Danger),
        button('clean:cancel', 'Cancel', ButtonStyle.Secondary),
      )],
    });

    const collector = reply.createMessageComponentCollector({
      filter: i => i.user.id === message.author.id, time: 120000,
    });
    collector.on('collect', async (i) => {
      try {
        if (i.customId === 'clean:cancel') {
          collector.stop('done');
          return await i.update({ content: 'Cancelled. Nothing was deleted.', components: [] });
        }
        if (i.customId === 'clean:pick' || i.customId === 'clean:all') {
          picked = i.customId === 'clean:all' ? channels : channels.filter(c => i.values.includes(c.id));
          return await i.update({
            content: `Delete these **${picked.length}** channels? This can't be undone.\n${names(picked)}`,
            components: [row(
              button('clean:yes', 'Yes, delete', ButtonStyle.Danger),
              button('clean:cancel', 'Cancel', ButtonStyle.Secondary),
            )],
          });
        }
        collector.stop('done');
        await i.update({ content: `⏳ Deleting ${picked.length} channels…`, components: [] });
        let deleted = 0;
        for (const channel of picked) {
          await channel.delete(`!cleanchannels by ${message.author.tag}`).then(() => deleted++, () => {});
        }
        const failed = picked.length - deleted;
        await reply.edit(`✅ Deleted **${deleted}** channels.${failed ? ` ❌ ${failed} failed — check my permissions.` : ''}`);
      } catch (err) {
        console.error(`[cleanchannels] ${err.message}`);
      }
    });
    collector.on('end', (_, reason) => {
      if (reason === 'time') reply.edit({ components: [] }).catch(() => {});
    });
  },
};
