// stub: no live integration; no credentials wired
// X intake adapter stub. poll never reads the network; parse maps a fixture post to a raw report.
const toReport = (post) => ({
  url: `https://x.com/${post.author.username}/status/${post.id}`,
  author: post.author.username,
  text: post.text,
  time: post.created_at,
  source_event_id: `x-post:${post.id}`,
});

const parse = (payload) => (Array.isArray(payload) ? payload : [payload]).map(toReport);

export default { poll: async () => [], parse };
