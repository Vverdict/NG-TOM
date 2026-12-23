const { buildPanelPayload, setIdpRole } = require('./idp-panel');

// !idppanel [@role] — posts the IDP panel. Members of @role may send IDP too.
module.exports = {
  name: 'idppanel',
  aliases: ['idp'],
  description: 'Post the IDP panel (usage: !idppanel or !idppanel @role)',
  adminOnly: true,

  async execute(message) {
    const role = message.mentions.roles.first();
    if (role) setIdpRole(message.guildId, role.id);
    await message.channel.send(buildPanelPayload());
    await message.delete().catch(() => {});
  },
};
