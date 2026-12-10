export default { async github() { return { issues: [{number: 8, title: "server.acme.com", labels: [], state: 'OPEN'}], queue: ['8'] }; }, async local() { return { issues: [], recentMerges: [] }; } };
