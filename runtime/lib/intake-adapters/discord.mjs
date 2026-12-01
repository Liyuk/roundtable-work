// stub: no live integration; no credentials wired
// Discord intake adapter stub. poll never reads the network; parse maps a fixture message to a raw report.
const toReport = (msg) => ({
  url: `https://discord.com/channels/${msg.guild_id}/${msg.channel_id}/${msg.id}`,
  author: msg.author.username,
  text: msg.content,
  time: msg.timestamp,
  source_event_id: `discord-msg:${msg.id}`,
});

const parse = (payload) => (Array.isArray(payload) ? payload : [payload]).map(toReport);

export default { poll: async () => [], parse };
