// Should Mongoose build indexes automatically every time the server starts?
//
//   development / test : yes (convenient, small local databases)
//   production         : NO by default. Building an index on a big collection at startup can be slow,
//                        and a failure there is only an event, not a crash. In production, indexes are
//                        created deliberately with `npm run indexes:check` / `--apply` instead.
//
// MONGOOSE_AUTO_INDEX=true|false overrides either default. Any other value stops the server at
// startup (as with TRUST_PROXY) instead of silently picking one.

function resolveAutoIndex(env = process.env) {
  const raw = env.MONGOOSE_AUTO_INDEX;
  if (raw === undefined || String(raw).trim() === '') {
    return { autoIndex: env.NODE_ENV !== 'production', source: 'default' };
  }
  const value = String(raw).trim().toLowerCase();
  if (value === 'true') return { autoIndex: true, source: 'MONGOOSE_AUTO_INDEX' };
  if (value === 'false') return { autoIndex: false, source: 'MONGOOSE_AUTO_INDEX' };
  throw new Error('MONGOOSE_AUTO_INDEX must be "true" or "false"');
}

module.exports = { resolveAutoIndex };
