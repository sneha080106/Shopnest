const jwt = require('jsonwebtoken');

// The token carries the user's tokenVersion ("tv"). Bumping that number on the user (log out of all
// devices, password reset) makes every token issued before it stop working. Pinning the algorithm
// means a token can never choose a weaker one for itself.
function generateToken(userId, tokenVersion = 0) {
  return jwt.sign({ id: userId, tv: tokenVersion || 0 }, process.env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d'
  });
}

module.exports = generateToken;
