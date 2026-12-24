const { buildPanelPayload, setIdpRole } = require('./idp-panel');

// !idppanel wow|ww [@role] — posts that IDP panel. Members of @role may send IDP too.
module.exports = {
  name: 'idppanel',
  aliases: ['idp'],
  description: 'Post an IDP panel (usage: !idppanel wow or !idppanel ww, optional @role)',
  adminOnly: true,

  async execute(message, args) {
    const kind = (args || []).map(a => a.toLowerCase()).find(a => a === 'wow' || a === 'ww');
    if (!kind) return message.reply('❌ Use `!idppanel wow` or `!idppanel ww`.');
    const role = message.mentions.roles.first();
    if (role) setIdpRole(message.guildId, role.id);
    await message.channel.send(buildPanelPayload(kind));
    await message.delete().catch(() => {});
  },
};
