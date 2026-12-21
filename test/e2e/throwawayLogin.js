// A sign-in made up for each test run; the users it is given to live in a
// database the run drops afterwards. Mixed case, a digit and a symbol, to pass
// the password rule.
const { randomBytes } = require('crypto');

module.exports = () => `${randomBytes(9).toString('hex')}Q${Date.now() % 10}#`;
