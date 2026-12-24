const { buildPanelPayload } = require('./idp-panel');

// !idppanel wow|ww — posts that IDP panel. Who may use it is set in idp-panel.js.
module.exports = {
  name: 'idppanel',
  aliases: ['idp'],
  description: 'Post an IDP panel (usage: !idppanel wow or !idppanel ww)',
  adminOnly: true,

  async execute(message, args) {
    const kind = (args || []).map(a => a.toLowerCase()).find(a => a === 'wow' || a === 'ww');
    if (!kind) return message.reply('❌ Use `!idppanel wow` or `!idppanel ww`.');
    await message.channel.send(buildPanelPayload(kind));
    await message.delete().catch(() => {});
  },
};
